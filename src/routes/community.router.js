import Router from 'express-promise-router';
import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import pool from '../lib/connection.js';
import { authenticateJWT } from '../middleware/auth.middleware.js';
import { matching } from './activities.router.js';
import { sendInvitationEmail, sendSecretSantaEmail } from '../services/email.service.js';
import { rateLimit } from '../middleware/rate-limit.middleware.js';
import { encryptDeliveryUrl, decryptDeliveryUrl } from '../utils/private-url.crypto.js';
export { encryptDeliveryUrl, decryptDeliveryUrl } from '../utils/private-url.crypto.js';

const router = Router();
const fail = (res, message, status = 400) => res.status(status).json({ message });
const hashToken = value => crypto.createHash('sha256').update(value).digest('hex');
const accessCodeHash = (activityId, participantId, code) =>
  crypto.createHmac('sha256', process.env.JWT_SECRET).update(`${activityId}:${participantId}:${code}`).digest('hex');
const normalizedEmail = value => value ? String(value).trim().toLowerCase() : null;
const invitationRateKey = req => {
  const token = String(req.body?.token || '');
  return /^[a-f0-9]{64}$/i.test(token) ? hashToken(token) : 'invalid';
};
const frontendUrl = () => String(process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');
function whatsappNumber(phone) {
  const digits = String(phone || '').replace(/\D/g, '').replace(/^00/, '');
  return /^3\d{9}$/.test(digits) ? `57${digits}` : digits;
}

// El teléfono se compara completo después de normalizar el indicativo local.
function normalizeGuestPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '').replace(/^00/, '');
  return /^3\d{9}$/.test(digits) ? `57${digits}` : digits;
}

export const buildPreparedWhatsapp = row => {
  const privateUrl = decryptDeliveryUrl(row.delivery_url);
  const message = `Para: ${row.participant_name}

Tu asignación privada de ${row.name} ya está lista. Ábrela en La Vaquichanchi: ${privateUrl}

Si compartes este número, entrega el enlace solo a la persona indicada. No compartas su PIN.`;
  return {
    notificationId: row.id,
    participantId: row.participant_id,
    participantName: row.participant_name,
    whatsappUrl: `https://wa.me/${whatsappNumber(row.phone)}?text=${encodeURIComponent(message)}`,
  };
};
const tx = async fn => {
  const db = await pool.connect();
  try { await db.query('BEGIN'); const result = await fn(db); await db.query('COMMIT'); return result; }
  catch (error) { await db.query('ROLLBACK'); throw error; }
  finally { db.release(); }
};

async function getActivity(db, id, principal, lock = false) {
  const { rows } = await db.query(`
    SELECT a.*, to_char(a.event_on,'YYYY-MM-DD') AS event_on, COALESCE(a.owner_id,g.owneruserid) AS effective_owner,
      EXISTS(SELECT 1 FROM ActivityParticipants p WHERE p.activity_id=a.id AND p.user_id=$2) AS user_member,
      EXISTS(SELECT 1 FROM ActivityParticipants p WHERE p.activity_id=a.id AND p.guest_id=$3) AS guest_member,
      EXISTS(SELECT 1 FROM ActivityParticipants p WHERE p.activity_id=a.id AND p.user_id=$2 AND p.role IN ('admin','responsible')) AS participant_manager
    FROM Activities a LEFT JOIN Groups g ON g.id=a.group_id
    WHERE a.id=$1 ${lock ? 'FOR UPDATE OF a' : ''}`,
    [id, principal.userId || null, principal.guestId || null]);
  const activity = rows[0];
  if (!activity) return null;
  if (activity.effective_owner !== principal.userId && activity.created_by !== principal.userId && !activity.user_member && !activity.guest_member) return null;
  return activity;
}

function guestOrUser(req, res, next) {
  const header = req.headers.authorization || '';
  try {
    const payload = jwt.verify(header.replace(/^Bearer\s+/i, ''), process.env.JWT_SECRET);
    req.principal = { userId: payload.id || null, guestId: payload.guestId || null, scope: payload.scope || null };
    if (!req.principal.userId && !req.principal.guestId) throw new Error('invalid');
    next();
  } catch { fail(res, 'Acceso inválido o vencido', 401); }
}

// Consulta el estado sin reclamar la invitación ni mostrar datos del sorteo.
router.post('/invitations/status', rateLimit({ max: 30, keyFor: invitationRateKey }), async (req, res) => {
  const token = String(req.body.token || '');
  if (!/^[a-f0-9]{64}$/i.test(token)) return res.json({ state: 'unavailable' });
  const row = (await pool.query(`SELECT i.scope_type,i.scope_id,i.claimed_at,i.revoked_at,i.expires_at>NOW() AS unexpired,
    EXISTS(SELECT 1 FROM Activities a WHERE i.scope_type='activity' AND a.id=i.scope_id
      AND a.type='secret_santa' AND a.status IN ('drawn','closed')) AS recoverable
    FROM Invitations i WHERE token_hash=$1`, [hashToken(token)])).rows[0];
  const state = !row ? 'unknown' : row.revoked_at ? 'revoked' :
    (!row.unexpired && !row.recoverable) ? 'expired' : row.claimed_at ? 'claimed' : 'new';
  res.set('Cache-Control', 'no-store').json({ state, scopeType:row?.scope_type,
    activityId:row?.scope_type==='activity'?row.scope_id:undefined });
});

// Reclama una invitación de un solo uso y entrega una sesión limitada al alcance invitado.
router.post('/invitations/claim', rateLimit({ max: 8, keyFor: invitationRateKey }), async (req, res) => {
  const { token, pin } = req.body;
  if (!/^[a-f0-9]{64}$/i.test(String(token || '')) || !/^\d{4,8}$/.test(String(pin || ''))) return fail(res, 'Token y PIN de 4 a 8 dígitos requeridos');
  try {
    const invitation = await tx(async db => {
      const row = (await db.query(`SELECT i.*, i.expires_at>NOW() AS unexpired,
        EXISTS(SELECT 1 FROM Activities a WHERE i.scope_type='activity' AND a.id=i.scope_id
          AND a.type='secret_santa' AND a.status IN ('drawn','closed')) AS recoverable
        FROM Invitations i WHERE token_hash=$1 AND revoked_at IS NULL FOR UPDATE OF i`, [hashToken(token)])).rows[0];
      if (!row || (!row.unexpired && !row.recoverable))
        throw new Error('La invitación ya no está disponible. Pide que te la reenvíen.');
      if (row.claimed_at) return null;
      const pinHash = await bcrypt.hash(String(pin), 10);
      await db.query('UPDATE Invitations SET pin_hash=$1,claimed_at=NOW() WHERE id=$2', [pinHash, row.id]);
      await db.query("INSERT INTO AuditLog(actor_guest_id,scope_type,scope_id,action,after_data) VALUES($1,$2,$3,'invitation_claimed',$4)", [row.guest_id,row.scope_type,row.scope_id,JSON.stringify({invitationId:row.id})]);
      return row;
    });
    if (!invitation) {
      return res.status(409).json({
        code: 'INVITATION_ALREADY_CLAIMED',
        message: 'Esta invitación ya tiene un PIN. Ingresa el PIN que creaste.',
      });
    }
    const accessToken = jwt.sign({ guestId: invitation.guest_id, scope: { type: invitation.scope_type, id: invitation.scope_id } }, process.env.JWT_SECRET, { expiresIn: '12h' });
    res.json({ accessToken, scope: { type: invitation.scope_type, id: invitation.scope_id } });
  } catch (error) { fail(res, error.message); }
});

// Una sesión invitada puede renovarse con su PIN, pero únicamente para su invitación.
router.post('/invitations/access', rateLimit({ max: 30, keyFor: invitationRateKey }), async (req, res) => {
  const token = String(req.body.token || ''), pin = String(req.body.pin || '');
  if (!/^[a-f0-9]{64}$/i.test(token) || !/^\d{4,8}$/.test(pin))
    return fail(res, 'PIN o invitación inválidos', 401);
  const result = await tx(async db => {
    const row = (await db.query(`SELECT i.*, i.expires_at>NOW() AS unexpired,
      EXISTS(SELECT 1 FROM Activities a WHERE i.scope_type='activity' AND a.id=i.scope_id
        AND a.type='secret_santa' AND a.status IN ('drawn','closed')) AS recoverable
      FROM Invitations i WHERE token_hash=$1 AND revoked_at IS NULL AND claimed_at IS NOT NULL FOR UPDATE OF i`,
      [hashToken(token)])).rows[0];
    if (!row || (!row.unexpired && !row.recoverable)) return { invalid: true };
    if (row.locked_until && new Date(row.locked_until) > new Date()) return { locked: true };
    if (!row.pin_hash || !(await bcrypt.compare(pin, row.pin_hash))) {
      const attempts = row.locked_until ? 1 : Number(row.failed_pin_attempts || 0) + 1;
      await db.query(`UPDATE Invitations SET failed_pin_attempts=$1,
        locked_until=CASE WHEN $1>=5 THEN NOW()+INTERVAL '15 minutes' ELSE NULL END WHERE id=$2`,
        [attempts,row.id]);
      return { invalid: true, locked: attempts >= 5 };
    }
    await db.query('UPDATE Invitations SET failed_pin_attempts=0,locked_until=NULL WHERE id=$1', [row.id]);
    return { row };
  });
  if (result.locked) return fail(res, 'Demasiados intentos. Espera 15 minutos antes de volver a intentar.', 429);
  if (result.invalid) return fail(res, 'PIN o invitación inválidos. Si cambió el enlace, usa la última invitación.', 401);
  const accessToken = jwt.sign({ guestId: result.row.guest_id, scope: { type: result.row.scope_type, id: result.row.scope_id } }, process.env.JWT_SECRET, { expiresIn: '12h' });
  res.json({ accessToken, scope: { type: result.row.scope_type, id: result.row.scope_id } });
});

// El enlace fijo identifica la actividad. El PIN identifica al invitado que ya
// aceptó su invitación. La fecha de vencimiento limita la aceptación inicial.
router.post('/activities/:id/private/access', rateLimit({ max: 30,
  keyFor: req => hashToken(String(req.body.identifier || '').trim().toLowerCase().slice(0, 254)) }), async (req, res) => {
  const id = Number(req.params.id);
  const identifier = String(req.body.identifier || '').trim().toLowerCase();
  const pin = String(req.body.pin || '');
  const invalid = () => fail(res, 'El contacto o el PIN no son válidos.', 401);
  const name = String(req.body.name || '').trim().toLowerCase().slice(0,100);
  const email = identifier.includes('@');
  const phone = email ? null : normalizeGuestPhone(identifier);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647 || identifier.length > 254 ||
      !/^\d{4,8}$/.test(pin) || (email ? !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identifier) : !/^\d{10,15}$/.test(phone))) return invalid();

  const result = await tx(async db => {
    const { rows } = await db.query(`SELECT i.*, g.phone
      FROM Invitations i JOIN Guests g ON g.id=i.guest_id
      JOIN ActivityParticipants p ON p.guest_id=i.guest_id AND p.activity_id=i.scope_id
      JOIN Activities a ON a.id=p.activity_id
      WHERE i.scope_type='activity' AND i.scope_id=$1 AND i.revoked_at IS NULL
        AND i.claimed_at IS NOT NULL AND i.pin_hash IS NOT NULL
        AND a.type='secret_santa' AND p.recipient_participant_id IS NOT NULL
        AND ${email ? 'LOWER(TRIM(g.email))=$2' : "RIGHT(regexp_replace(COALESCE(g.phone,''),'[^0-9]','','g'),10)=RIGHT($2,10)"}
      AND ($3='' OR LOWER(TRIM(g.name))=$3)
      ORDER BY i.id DESC LIMIT 100 FOR UPDATE OF i`, [id, email ? identifier : phone, name]);
    const matches = email ? rows : rows.filter(row => normalizeGuestPhone(row.phone) === phone);
    if (matches.length !== 1) return { invalid: true };
    const invitation = matches[0];
    if (invitation.locked_until && new Date(invitation.locked_until) > new Date()) return { locked: true };
    if (!(await bcrypt.compare(pin, invitation.pin_hash))) {
      const attempts = invitation.locked_until ? 1 : Number(invitation.failed_pin_attempts || 0) + 1;
      await db.query(`UPDATE Invitations SET failed_pin_attempts=$1,
        locked_until=CASE WHEN $1>=5 THEN NOW()+INTERVAL '15 minutes' ELSE NULL END WHERE id=$2`,
      [attempts, invitation.id]);
      return { locked: attempts >= 5, invalid: true };
    }
    await db.query('UPDATE Invitations SET failed_pin_attempts=0,locked_until=NULL WHERE id=$1', [invitation.id]);
    return { guestId: invitation.guest_id };
  });
  if (result.locked) return fail(res, 'Demasiados intentos. Inténtalo de nuevo cuando termine el bloqueo.', 429);
  if (result.invalid) return invalid();
  const accessToken = jwt.sign({ guestId: result.guestId, scope: { type: 'activity', id } }, process.env.JWT_SECRET, { expiresIn: '12h' });
  res.json({ accessToken, scope: { type: 'activity', id } });
});

// Recupera el PIN con el enlace individual y un código privado de la organización.
router.post('/invitations/reset-pin', rateLimit({ max: 30, keyFor: invitationRateKey }), async (req,res) => {
  const token=String(req.body.token || ''), code=String(req.body.code || ''), pin=String(req.body.pin || '');
  const invalid=()=>fail(res,'El enlace o el código privado no son válidos. Pide un código nuevo a la organización.',401);
  if (!/^[a-f0-9]{64}$/i.test(token) || !/^\d{10}$/.test(code) || !/^\d{4,8}$/.test(pin)) return invalid();
  const result=await tx(async db=>{
    const invite=(await db.query(`SELECT i.*,a.id AS activity_id,p.id AS participant_id
      FROM Invitations i JOIN Activities a ON i.scope_type='activity' AND a.id=i.scope_id
      JOIN ActivityParticipants p ON p.activity_id=a.id AND p.guest_id=i.guest_id
      WHERE i.token_hash=$1 AND i.revoked_at IS NULL AND a.type='secret_santa'
      AND a.status IN ('drawn','closed') FOR UPDATE OF a,i`,[hashToken(token)])).rows[0];
    if(!invite)return null;
    const row=(await db.query(`SELECT * FROM ActivityAccessCodes WHERE participant_id=$1
      AND used_at IS NULL AND expires_at>NOW() FOR UPDATE`,[invite.participant_id])).rows[0];
    if(!row || (row.locked_until && new Date(row.locked_until)>new Date()))return null;
    const expected=Buffer.from(accessCodeHash(invite.activity_id,invite.participant_id,code),'hex');
    const actual=Buffer.from(row.code_hash,'hex');
    if(actual.length!==expected.length || !crypto.timingSafeEqual(actual,expected)){
      const attempts=row.locked_until?1:Number(row.failed_attempts)+1;
      await db.query(`UPDATE ActivityAccessCodes SET failed_attempts=$1,
        locked_until=CASE WHEN $1>=5 THEN NOW()+INTERVAL '15 minutes' ELSE NULL END WHERE participant_id=$2`,
      [attempts,invite.participant_id]);
      return null;
    }
    await db.query(`UPDATE Invitations SET pin_hash=$1,claimed_at=NOW(),failed_pin_attempts=0,
      locked_until=NULL WHERE id=$2`,[await bcrypt.hash(pin,10),invite.id]);
    await db.query('UPDATE ActivityAccessCodes SET used_at=NOW() WHERE participant_id=$1',[invite.participant_id]);
    await db.query(`INSERT INTO AuditLog(actor_guest_id,scope_type,scope_id,action,after_data)
      VALUES($1,'activity',$2,'participant_pin_reset',$3)`,[invite.guest_id,invite.activity_id,JSON.stringify({participantId:invite.participant_id})]);
    return invite;
  });
  if(!result)return invalid();
  const accessToken=jwt.sign({guestId:result.guest_id,scope:{type:'activity',id:result.activity_id}},
    process.env.JWT_SECRET,{expiresIn:'12h'});
  res.json({accessToken,scope:{type:'activity',id:result.activity_id}});
});

router.get('/activities/:id/private', guestOrUser, async (req, res) => {
  const a = await getActivity(pool, req.params.id, req.principal);
  if (!a || (req.principal.guestId && (req.principal.scope?.type !== 'activity' || Number(req.principal.scope.id) !== a.id))) return fail(res, 'Actividad no encontrada', 404);
  const participant = (await pool.query(`SELECT p.id,p.number,r.id AS recipient_id,COALESCE(ru.name,rg.name) AS recipient_name
    FROM ActivityParticipants p LEFT JOIN ActivityParticipants r ON r.id=p.recipient_participant_id
    LEFT JOIN Users ru ON ru.id=r.user_id LEFT JOIN Guests rg ON rg.id=r.guest_id
    WHERE p.activity_id=$1 AND (p.user_id=$2 OR p.guest_id=$3)`, [a.id,req.principal.userId || null,req.principal.guestId || null])).rows[0];
  const isOrganizer = Boolean(req.principal.userId &&
    (a.effective_owner === req.principal.userId || a.created_by === req.principal.userId));
  res.json({ id:a.id,type:a.type,name:a.name,eventOn:a.event_on,budget:a.budget,status:a.status,
    isOrganizer, isParticipant:Boolean(participant), myNumber:participant?.number,
    myRecipient:participant?.recipient_id ? { id:participant.recipient_id,name:participant.recipient_name } : null });
});

router.get('/natilleras/:id/private', guestOrUser, async(req,res)=>{
  if(req.principal.guestId&&(req.principal.scope?.type!=='natillera'||Number(req.principal.scope.id)!==Number(req.params.id)))return fail(res,'Natillera no encontrada',404);
  const participant=(await pool.query(`SELECT p.id,p.role,n.id natillera_id,n.name,n.purpose,n.status,n.contribution,n.frequency,n.starts_on,n.ends_on,n.profit_distribution,
    COALESCE(SUM(c.amount),0) contributed FROM NatilleraParticipants p JOIN Natilleras n ON n.id=p.natillera_id
    LEFT JOIN NatilleraParticipantContributions c ON c.participant_id=p.id
    WHERE n.id=$1 AND (p.user_id=$2 OR p.guest_id=$3) GROUP BY p.id,n.id`,[req.params.id,req.principal.userId||null,req.principal.guestId||null])).rows[0];
  if(!participant)return fail(res,'Natillera no encontrada',404);
  res.json({...participant,contributed:Number(participant.contributed),notice:'Registrado en La Vaquichanchi · pagado por fuera'});
});

router.use(authenticateJWT);

router.post('/activities/:id/restore-original-invitations', rateLimit({ max: 10, keyFor: req => req.userId }), async (req,res) => {
  try {
    const count=await tx(async db=>{
      const activity=await getActivity(db,req.params.id,{userId:req.userId},true);
      if(!activity || activity.effective_owner!==req.userId || activity.type!=='secret_santa' ||
        !['drawn','closed'].includes(activity.status)) throw new Error('No autorizado.');
      const rows=(await db.query(`SELECT i.* FROM Invitations i JOIN ActivityParticipants p
        ON p.activity_id=i.scope_id AND p.guest_id=i.guest_id
        WHERE i.scope_type='activity' AND i.scope_id=$1 ORDER BY i.id FOR UPDATE OF i`,[activity.id])).rows;
      const groups=new Map();
      for(const row of rows){if(!groups.has(row.guest_id))groups.set(row.guest_id,[]);groups.get(row.guest_id).push(row);}
      let restored=0;
      for(const invitations of groups.values()){
        const original=invitations[0];
        if(!original.revoked_at)continue;
        const current=invitations.find(i=>!i.revoked_at);
        const pin=original.pin_hash?original:current?.pin_hash?current:null;
        await db.query(`UPDATE Invitations SET revoked_at=NOW() WHERE scope_type='activity'
          AND scope_id=$1 AND guest_id=$2 AND revoked_at IS NULL`,[activity.id,original.guest_id]);
        await db.query(`UPDATE Invitations SET revoked_at=NULL,expires_at=NOW()+INTERVAL '7 days',
          pin_hash=$1,claimed_at=$2,failed_pin_attempts=0,locked_until=NULL WHERE id=$3`,
        [pin?.pin_hash||null,pin?.claimed_at||null,original.id]);
        restored++;
      }
      await db.query(`INSERT INTO AuditLog(actor_user_id,scope_type,scope_id,action,after_data)
        VALUES($1,'activity',$2,'original_invitations_restored',$3)`,
      [req.userId,activity.id,JSON.stringify({restored})]);
      return restored;
    });
    res.json({restored:count});
  } catch(error){fail(res,error.message,400);}
});

router.post('/activities/:id/participants/:participantId/access-code', rateLimit({ max: 30, keyFor: req => req.userId }), async (req,res) => {
  try {
    const code = String(crypto.randomInt(1000000000,10000000000));
    await tx(async db => {
      const activity = await getActivity(db,req.params.id,{userId:req.userId},true);
      if (!activity || activity.effective_owner !== req.userId || activity.type !== 'secret_santa' ||
          !['drawn','closed'].includes(activity.status)) throw new Error('No autorizado.');
      const participant = (await db.query(`SELECT id FROM ActivityParticipants
        WHERE id=$1 AND activity_id=$2 AND guest_id IS NOT NULL AND recipient_participant_id IS NOT NULL`,
      [req.params.participantId,activity.id])).rows[0];
      if (!participant) throw new Error('El participante no tiene una asignación de invitado.');
      await db.query(`INSERT INTO ActivityAccessCodes(participant_id,code_hash,expires_at)
        VALUES($1,$2,NOW()+INTERVAL '15 minutes') ON CONFLICT(participant_id) DO UPDATE
        SET code_hash=EXCLUDED.code_hash,expires_at=EXCLUDED.expires_at,used_at=NULL,failed_attempts=0,locked_until=NULL`,
      [participant.id,accessCodeHash(activity.id,participant.id,code)]);
    });
    res.set('Cache-Control','no-store').json({ code, expiresInHours:24 });
  } catch (error) { fail(res,error.message,400); }
});

router.post('/activities/:id/restore-invitation', rateLimit({ max: 20, keyFor: req => req.userId }), async (req, res) => {
  const token = String(req.body.token || '');
  if (!/^[a-f0-9]{64}$/i.test(token)) return fail(res, 'Enlace de invitación inválido.');
  try {
    await tx(async db => {
      const activity = await getActivity(db, req.params.id, { userId: req.userId }, true);
      if (!activity || activity.effective_owner !== req.userId || activity.type !== 'secret_santa')
        throw new Error('Solo la persona organizadora puede reactivar este enlace.');
      const invitation = (await db.query(`SELECT i.* FROM Invitations i
        JOIN ActivityParticipants p ON p.guest_id=i.guest_id AND p.activity_id=i.scope_id
        WHERE i.token_hash=$1 AND i.scope_type='activity' AND i.scope_id=$2 FOR UPDATE OF i`,
      [hashToken(token), activity.id])).rows[0];
      if (!invitation) throw new Error('El enlace no corresponde a un invitado de esta actividad.');
      const claimUrl=`${frontendUrl()}/invitacion?token=${token}&next=${encodeURIComponent(`/actividades/${activity.id}/privado`)}`;
      await db.query(`UPDATE Notifications SET delivery_url=$1 WHERE activity_id=$2
        AND participant_id IN (SELECT id FROM ActivityParticipants WHERE activity_id=$2 AND guest_id=$3)`,
      [encryptDeliveryUrl(claimUrl),activity.id,invitation.guest_id]);
      if (!invitation.revoked_at) return;
      const active = (await db.query(`SELECT * FROM Invitations WHERE scope_type='activity'
        AND scope_id=$1 AND guest_id=$2 AND revoked_at IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [activity.id, invitation.guest_id])).rows[0];
      const previousPin = invitation.pin_hash ? invitation : active?.pin_hash ? active : null;
      await db.query(`UPDATE Invitations SET revoked_at=NOW() WHERE scope_type='activity'
        AND scope_id=$1 AND guest_id=$2 AND revoked_at IS NULL`, [activity.id, invitation.guest_id]);
      await db.query(`UPDATE Invitations SET revoked_at=NULL,expires_at=NOW()+INTERVAL '7 days',
        pin_hash=$1,claimed_at=$2,failed_pin_attempts=0,locked_until=NULL WHERE id=$3`,
      [previousPin?.pin_hash || null, previousPin?.claimed_at || null, invitation.id]);
      await db.query(`INSERT INTO AuditLog(actor_user_id,scope_type,scope_id,action,after_data)
        VALUES($1,'activity',$2,'invitation_restored',$3)`,
      [req.userId, activity.id, JSON.stringify({ invitationId: invitation.id })]);
    });
    res.json({ ok: true });
  } catch (error) { fail(res, error.message, 400); }
});

// Vincula la participación existente después de demostrar acceso al PIN.
// Se conserva el ID del participante para mantener intactas todas las asignaciones.
router.post('/activities/:id/link-participation', rateLimit({ max: 8, keyFor: req => req.userId }), async (req, res) => {
  let guest;
  try {
    guest = jwt.verify(String(req.body.guestAccessToken || ''), process.env.JWT_SECRET);
    if (!guest.guestId || guest.scope?.type !== 'activity' ||
        Number(guest.scope.id) !== Number(req.params.id)) throw new Error('invalid');
  } catch {
    return fail(res, 'Vuelve a entrar con el PIN de esta actividad.', 401);
  }
  try {
    await tx(async db => {
      const activity = await getActivity(db, req.params.id, { userId: req.userId }, true);
      // Solo el organizador o un miembro de la actividad puede vincular desde aquí.
      // El acceso del invitado se valida de nuevo contra la invitación vigente.
      if (!activity) throw new Error('No tienes acceso a esta actividad.');
      const invitation = await db.query(`SELECT id FROM Invitations WHERE scope_type='activity'
        AND scope_id=$1 AND guest_id=$2 AND revoked_at IS NULL AND claimed_at IS NOT NULL
        AND pin_hash IS NOT NULL FOR UPDATE`, [req.params.id, guest.guestId]);
      if (!invitation.rowCount) throw new Error('La invitación ya no está disponible.');
      const existing = await db.query('SELECT id FROM ActivityParticipants WHERE activity_id=$1 AND user_id=$2', [req.params.id, req.userId]);
      if (existing.rowCount) throw new Error('Tu cuenta ya tiene una participación en esta actividad.');
      const updated = await db.query(`UPDATE ActivityParticipants SET user_id=$1,guest_id=NULL
        WHERE activity_id=$2 AND guest_id=$3 RETURNING id`, [req.userId, req.params.id, guest.guestId]);
      if (updated.rowCount !== 1) throw new Error('No encontramos esa participación.');
      await db.query(`INSERT INTO AuditLog(actor_user_id,scope_type,scope_id,action,after_data)
        VALUES($1,'activity',$2,'participant_linked',$3)`,
      [req.userId, req.params.id, JSON.stringify({ participantId: updated.rows[0].id })]);
    });
    res.json({ ok: true });
  } catch (error) {
    fail(res, error.message, 409);
  }
});
router.use((req, res, next) => {
  if (!Number.isInteger(req.userId) || req.userId <= 0) {
    return fail(res, 'Acceso inválido o vencido', 401);
  }
  next();
});

router.post('/guests', async (req, res) => {
  const name = String(req.body.name || '').trim(), email = normalizedEmail(req.body.email), phone = String(req.body.phone || '').trim() || null;
  if (!name || (!email && !phone)) return fail(res, 'Nombre y correo o WhatsApp son requeridos');
  const existing = email ? (await pool.query('SELECT * FROM Guests WHERE created_by=$1 AND LOWER(email)=LOWER($2) AND claimed_user_id IS NULL',[req.userId,email])).rows[0] : null;
  if (existing) return res.json(existing);
  const row = (await pool.query('INSERT INTO Guests(name,email,phone,created_by) VALUES($1,$2,$3,$4) RETURNING *',[name,email,phone,req.userId])).rows[0];
  res.status(201).json(row);
});

router.post('/natilleras/:id/invitations',async(req,res)=>{
  const participant=(await pool.query(`SELECT p.*,g.name,g.email,g.phone,n.name natillera_name,n.owner_id FROM NatilleraParticipants p JOIN Guests g ON g.id=p.guest_id JOIN Natilleras n ON n.id=p.natillera_id WHERE p.id=$1 AND n.id=$2`,[req.body.participantId,req.params.id])).rows[0];
  if(!participant||participant.owner_id!==req.userId)return fail(res,'No autorizado',403);
  await pool.query("UPDATE Invitations SET revoked_at=NOW() WHERE scope_type='natillera' AND scope_id=$1 AND guest_id=$2 AND revoked_at IS NULL",[req.params.id,participant.guest_id]);
  const raw=crypto.randomBytes(32).toString('hex');
  const invitation=(await pool.query("INSERT INTO Invitations(scope_type,scope_id,guest_id,token_hash,expires_at,created_by) VALUES('natillera',$1,$2,$3,NOW()+INTERVAL '7 days',$4) RETURNING id,expires_at",[req.params.id,participant.guest_id,hashToken(raw),req.userId])).rows[0];
  const claimUrl=`${frontendUrl()}/invitacion?token=${raw}`;let emailStatus='not_applicable';
  if(participant.email){try{await sendInvitationEmail(participant.email,{activityName:participant.natillera_name,claimUrl});emailStatus='sent';}catch(error){emailStatus='failed';console.error('No se pudo enviar invitación:',error.message);}}
  const whatsappUrl=participant.phone?`https://wa.me/${participant.phone.replace(/\D/g,'')}?text=${encodeURIComponent(`Te invitaron a la natillera ${participant.natillera_name}. Abre ${claimUrl}`)}`:null;
  res.status(201).json({id:invitation.id,expiresAt:invitation.expires_at,emailStatus,whatsappUrl});
});

router.post('/natilleras/:id/quotas',async(req,res)=>{
  const {kind='extraordinary',name,dueOn,amount}=req.body;
  if(!['ordinary','extraordinary','late_fee'].includes(kind)||!String(name||'').trim()||!/^\d{4}-\d{2}-\d{2}$/.test(dueOn||'')||Number(amount)<0)return fail(res,'Cuota inválida');
  const role=(await pool.query('SELECT p.role,n.status FROM NatilleraParticipants p JOIN Natilleras n ON n.id=p.natillera_id WHERE p.natillera_id=$1 AND p.user_id=$2',[req.params.id,req.userId])).rows[0];
  if(!role||!['admin','treasurer'].includes(role.role)||role.status!=='active')return fail(res,'No autorizado',403);
  const row=(await pool.query("INSERT INTO NatilleraQuotas(natillera_id,kind,name,due_on,amount,audience,created_by) VALUES($1,$2,$3,$4,$5,'all',$6) RETURNING *",[req.params.id,kind,name.trim(),dueOn,Number(amount),req.userId])).rows[0];res.status(201).json(row);
});

router.post('/natilleras/:id/contributions',async(req,res)=>{
  const {participantId,quotaId=null,amount,kind='payment',note=null,adjustmentOf=null}=req.body;
  if(!['payment','adjustment','reversal'].includes(kind)||!Number(amount)||kind==='payment'&&Number(amount)<0)return fail(res,'Aporte inválido');
  try{const row=await tx(async db=>{
    const actor=(await db.query('SELECT p.role,n.status FROM NatilleraParticipants p JOIN Natilleras n ON n.id=p.natillera_id WHERE p.natillera_id=$1 AND p.user_id=$2 FOR UPDATE OF n',[req.params.id,req.userId])).rows[0];
    if(!actor||!['admin','treasurer'].includes(actor.role)||actor.status!=='active')throw new Error('No autorizado');
    const participant=(await db.query('SELECT * FROM NatilleraParticipants WHERE id=$1 AND natillera_id=$2',[participantId,req.params.id])).rows[0];if(!participant)throw new Error('Participante inválido');
    if(participant.guest_id&&!quotaId)throw new Error('Los aportes de invitados deben asociarse a una cuota');
    if(quotaId&&!(await db.query('SELECT 1 FROM NatilleraQuotas WHERE id=$1 AND natillera_id=$2',[quotaId,req.params.id])).rowCount)throw new Error('Cuota inválida');
    if(adjustmentOf&&!(await db.query('SELECT 1 FROM NatilleraParticipantContributions WHERE id=$1 AND natillera_id=$2',[adjustmentOf,req.params.id])).rowCount)throw new Error('Movimiento original inválido');
    const created=(await db.query('INSERT INTO NatilleraParticipantContributions(natillera_id,participant_id,quota_id,amount,kind,note,adjustment_of,recorded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[req.params.id,participantId,quotaId,Number(amount),kind,note,adjustmentOf,req.userId])).rows[0];
    await db.query("INSERT INTO AuditLog(actor_user_id,scope_type,scope_id,action,after_data) VALUES($1,'natillera',$2,$3,$4)",[req.userId,req.params.id,kind==='payment'?'contribution_recorded':'contribution_adjusted',JSON.stringify(created)]);return created;
  });res.status(201).json(row);}catch(error){fail(res,error.message,error.message==='No autorizado'?403:400);}
});

router.post('/natilleras/:id/ledger',async(req,res)=>{
  const {kind,amount,description,reversalOf=null}=req.body;
  if(!['general_expense','late_fee','adjustment'].includes(kind)||!Number(amount)||!String(description||'').trim())return fail(res,'Movimiento inválido');
  try{const row=await tx(async db=>{const actor=(await db.query('SELECT p.role,n.status FROM NatilleraParticipants p JOIN Natilleras n ON n.id=p.natillera_id WHERE p.natillera_id=$1 AND p.user_id=$2 FOR UPDATE OF n',[req.params.id,req.userId])).rows[0];if(!actor||!['admin','treasurer'].includes(actor.role)||actor.status!=='active')throw new Error('No autorizado');let finalAmount=kind==='general_expense'?-Math.abs(Number(amount)):kind==='late_fee'?Math.abs(Number(amount)):Number(amount);if(reversalOf){const original=(await db.query('SELECT * FROM NatilleraLedger WHERE id=$1 AND natillera_id=$2',[reversalOf,req.params.id])).rows[0];if(!original)throw new Error('Movimiento original inválido');finalAmount=-Number(original.amount);}const created=(await db.query('INSERT INTO NatilleraLedger(natillera_id,kind,amount,description,recorded_by) VALUES($1,$2,$3,$4,$5) RETURNING *',[req.params.id,kind,finalAmount,description.trim(),req.userId])).rows[0];await db.query("INSERT INTO AuditLog(actor_user_id,scope_type,scope_id,action,after_data) VALUES($1,'natillera',$2,$3,$4)",[req.userId,req.params.id,reversalOf?'ledger_reversed':'ledger_recorded',JSON.stringify({...created,reversalOf})]);return created;});res.status(201).json(row);}catch(error){fail(res,error.message,error.message==='No autorizado'?403:400);}
});

const activityTypes = ['secret_santa','raffle','sale','bazaar','bingo','game','food','other'];

function validateActivityDetails({ name, eventOn, budget = null, description = null }) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
    return 'Escribe un nombre de hasta 100 caracteres.';
  }
  const date = typeof eventOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(eventOn) ? new Date(eventOn + 'T00:00:00Z') : null;
  if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== eventOn || eventOn.startsWith('0000')) {
    return 'Selecciona una fecha válida.';
  }
  if (budget !== null && (!['string','number'].includes(typeof budget) ||
      !/^\d+(?:\.\d{1,2})?$/.test(String(budget)) || Number(budget) > 9999999999.99)) {
    return 'Escribe un presupuesto válido con hasta dos decimales.';
  }
  if (description !== null && (typeof description !== 'string' || description.length > 500)) {
    return 'Escribe una descripción de hasta 500 caracteres.';
  }
}

const canEditActivity = (activity, userId) =>
  activity.created_by === userId && activity.status === 'draft' && !activity.reconciled_at;

router.post('/activities', async (req, res) => {
  const { type, name, eventOn, budget = null, description = null, natilleraId = null, participants = [], leaderUserId = null, includeOrganizer = true } = req.body;
  if (!activityTypes.includes(type) || !Array.isArray(participants) || typeof includeOrganizer !== 'boolean') return fail(res, 'Datos de actividad inválidos');
  const validationError = validateActivityDetails(req.body);
  if (validationError) return fail(res, validationError);
  try {
    const activity = await tx(async db => {
      if (natilleraId) {
        const access = await db.query('SELECT 1 FROM Natilleras WHERE id=$1 AND owner_id=$2',[natilleraId,req.userId]);
        if (!access.rowCount) throw new Error('No puedes asociar esta natillera');
      }
      const row = (await db.query('INSERT INTO Activities(group_id,type,name,event_on,budget,status,created_by,owner_id,natillera_id,description) VALUES(NULL,$1,$2,$3,$4,\'draft\',$5,$5,$6,$7) RETURNING *',[type,name.trim(),eventOn,budget,req.userId,natilleraId,description])).rows[0];
      let natilleraParticipants=[];
      if(natilleraId)natilleraParticipants=(await db.query('SELECT user_id AS "userId" FROM NatilleraParticipants WHERE natillera_id=$1 AND user_id IS NOT NULL',[natilleraId])).rows;
      const refs = [
        ...(includeOrganizer ? [{ userId:req.userId, role:'admin' }] : []),
        ...natilleraParticipants,
        ...participants,
      ];
      for (const ref of refs) {
        const userId = ref.userId ? Number(ref.userId) : null, guestId = ref.guestId ? Number(ref.guestId) : null;
        if ((!userId && !guestId) || (userId && guestId)) throw new Error('Participante inválido');
        if (!includeOrganizer && userId === req.userId) continue;
        if (guestId && !(await db.query('SELECT 1 FROM Guests WHERE id=$1 AND created_by=$2',[guestId,req.userId])).rowCount) throw new Error('Invitado inválido');
        await db.query('INSERT INTO ActivityParticipants(activity_id,user_id,guest_id,role) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[row.id,userId,guestId,ref.role || 'participant']);
      }
      if(leaderUserId&&Number(leaderUserId)!==req.userId){const changed=await db.query("UPDATE ActivityParticipants SET role='responsible' WHERE activity_id=$1 AND user_id=$2",[row.id,Number(leaderUserId)]);if(!changed.rowCount)throw new Error('La persona líder debe participar en la actividad');}
      return row;
    });
    res.status(201).json(activity);
  } catch (error) { fail(res,error.message); }
});

router.get('/activities', async (req,res)=>{
  const {rows}=await pool.query(`SELECT DISTINCT a.id,a.type,a.name,to_char(a.event_on,'YYYY-MM-DD') event_on,a.budget,a.status,a.natillera_id,a.reconciled_at,a.created_at
    FROM Activities a LEFT JOIN Groups g ON g.id=a.group_id LEFT JOIN ActivityParticipants p ON p.activity_id=a.id
    WHERE a.owner_id=$1 OR a.created_by=$1 OR g.owneruserid=$1 OR p.user_id=$1 ORDER BY a.created_at DESC`,[req.userId]);
  res.json(rows);
});

router.get('/activities/:id', async (req, res) => {
  const a = await getActivity(pool,req.params.id,{userId:req.userId});
  if (!a) return fail(res,'Actividad no encontrada',404);
  const participants=(await pool.query(`SELECT p.id,p.role,p.number,p.user_id,p.guest_id,COALESCE(u.name,g.name) AS name,u.email AS user_email,g.email AS guest_email,COALESCE(u.phone,g.phone) AS phone
    FROM ActivityParticipants p LEFT JOIN Users u ON u.id=p.user_id LEFT JOIN Guests g ON g.id=p.guest_id WHERE p.activity_id=$1 ORDER BY name`,[a.id])).rows;
  const totals=(await pool.query(`SELECT COALESCE(SUM(CASE WHEN kind='income' THEN amount ELSE 0 END),0) income,COALESCE(SUM(CASE WHEN kind IN ('cost','expense') THEN amount ELSE 0 END),0) costs,COALESCE(SUM(CASE WHEN kind='adjustment' THEN amount ELSE 0 END),0) adjustments FROM FundraisingTransactions WHERE activity_id=$1 AND reversed_transaction_id IS NULL`,[a.id])).rows[0];
  const transactions=(await pool.query('SELECT * FROM FundraisingTransactions WHERE activity_id=$1 ORDER BY occurred_at DESC,id DESC',[a.id])).rows;
  const products=(await pool.query(`SELECT p.*,COALESCE(SUM(m.quantity),0) stock FROM InventoryProducts p LEFT JOIN InventoryMovements m ON m.product_id=p.id WHERE p.activity_id=$1 GROUP BY p.id ORDER BY p.name`,[a.id])).rows;
  const notifications=(await pool.query('SELECT status,channel,COUNT(*)::int count FROM Notifications WHERE activity_id=$1 GROUP BY status,channel ORDER BY status,channel',[a.id])).rows;
  let preparedWhatsapp=[];
  if(a.effective_owner===req.userId){
    const prepared=(await pool.query(`SELECT n.id,p.id participant_id,COALESCE(u.phone,g.phone) phone,COALESCE(u.name,g.name) participant_name,a.name,n.delivery_url
      FROM Notifications n JOIN Activities a ON a.id=n.activity_id JOIN ActivityParticipants p ON p.id=n.participant_id
      LEFT JOIN Users u ON u.id=p.user_id LEFT JOIN Guests g ON g.id=p.guest_id
      WHERE n.activity_id=$1 AND COALESCE(u.phone,g.phone) IS NOT NULL AND ((n.channel='whatsapp' AND n.status='prepared') OR (n.channel='email' AND n.status='failed'))`,[a.id])).rows;
    preparedWhatsapp=prepared.map(buildPreparedWhatsapp);
  }
  const winner=(await pool.query(`SELECT w.participant_id,w.number,COALESCE(u.name,g.name) name FROM ActivityParticipantWinners w JOIN ActivityParticipants p ON p.id=w.participant_id LEFT JOIN Users u ON u.id=p.user_id LEFT JOIN Guests g ON g.id=p.guest_id WHERE w.activity_id=$1`,[a.id])).rows[0]||null;
  res.json({...a,canEdit:canEditActivity(a, req.userId),participants,transactions,products:products.map(p=>({...p,stock:Number(p.stock)})),notifications,preparedWhatsapp,winner,summary:{income:Number(totals.income),costs:Number(totals.costs),adjustments:Number(totals.adjustments),net:Number(totals.income)-Number(totals.costs)+Number(totals.adjustments)}});
});

router.put('/activities/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) {
    return fail(res, 'Actividad no encontrada', 404);
  }
  const { name, eventOn, budget = null, description = null } = req.body;
  const validationError = validateActivityDetails(req.body);
  if (validationError) return fail(res, validationError);

  const result = await tx(async db => {
    const activity = await getActivity(db, id, { userId: req.userId }, true);
    if (!activity) return { status: 404, message: 'Actividad no encontrada' };
    if (activity.created_by !== req.userId) return { status: 403, message: 'No autorizado' };
    if (!canEditActivity(activity, req.userId)) {
      return { status: 409, message: 'Solo se pueden editar las actividades en borrador.' };
    }

    const { rows } = await db.query(
      `UPDATE Activities SET name=$2,event_on=$3,budget=$4,description=$5 WHERE id=$1
       RETURNING id,name,to_char(event_on,'YYYY-MM-DD') AS event_on,budget,description`,
      [activity.id, name.trim(), eventOn, budget, description],
    );
    return { activity: rows[0] };
  });
  if (!result.activity) return fail(res, result.message, result.status);
  res.json(result.activity);
});

router.post('/activities/:id/invitations', async (req,res) => {
  const { participantId } = req.body;
  try {
    const result=await tx(async db=>{
      const a=await getActivity(db,req.params.id,{userId:req.userId},true);
      if(!a||a.effective_owner!==req.userId)throw new Error('No autorizado');
      const p=(await db.query(`SELECT p.*,g.name,g.email,g.phone FROM ActivityParticipants p JOIN Guests g ON g.id=p.guest_id WHERE p.id=$1 AND p.activity_id=$2`,[participantId,a.id])).rows[0];
      if(!p)throw new Error('El participante no es un invitado');
      const existing=(await db.query("SELECT * FROM Invitations WHERE scope_type='activity' AND scope_id=$1 AND guest_id=$2 AND revoked_at IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE",[a.id,p.guest_id])).rows[0];
      let invitation=existing, claimUrl;
      if(existing){
        const notification=(await db.query('SELECT delivery_url FROM Notifications WHERE activity_id=$1 AND participant_id=$2',[a.id,p.id])).rows[0];
        const saved=notification?.delivery_url ? decryptDeliveryUrl(notification.delivery_url) : null;
        let savedToken;
        try { savedToken=new URL(saved).searchParams.get('token'); } catch {}
        if(!savedToken || hashToken(savedToken)!==existing.token_hash)
          throw new Error('Para reenviar, abre el enlace original y reactívalo desde allí.');
        claimUrl=saved;
      } else {
        const prior=(await db.query("SELECT 1 FROM Invitations WHERE scope_type='activity' AND scope_id=$1 AND guest_id=$2 LIMIT 1",[a.id,p.guest_id])).rowCount;
        if(prior)throw new Error('Reactiva el enlace original antes de reenviar.');
        const raw=crypto.randomBytes(32).toString('hex');
        invitation=(await db.query("INSERT INTO Invitations(scope_type,scope_id,guest_id,token_hash,expires_at,created_by) VALUES('activity',$1,$2,$3,NOW()+INTERVAL '7 days',$4) RETURNING id,expires_at",[a.id,p.guest_id,hashToken(raw),req.userId])).rows[0];
        claimUrl=`${frontendUrl()}/invitacion?token=${raw}&next=${encodeURIComponent(`/actividades/${a.id}/privado`)}`;
        await db.query('UPDATE Notifications SET delivery_url=$1 WHERE activity_id=$2 AND participant_id=$3',[encryptDeliveryUrl(claimUrl),a.id,p.id]);
      }
      return { invitation, claimUrl, participant:p, activity:a };
    });
    const claimUrl=result.claimUrl;
    let emailStatus='not_applicable';
    if(result.participant.email){try{await sendInvitationEmail(result.participant.email,{activityName:result.activity.name,participantName:result.participant.name,claimUrl});emailStatus='sent';}catch(error){emailStatus='failed';console.error('No se pudo enviar invitación:',error.message);}}
    const whatsappUrl=result.participant.phone?`https://wa.me/${whatsappNumber(result.participant.phone)}?text=${encodeURIComponent(`Para: ${result.participant.name}\n\nTe invitaron a ${result.activity.name} en La Vaquichanchi. Abre ${claimUrl}`)}`:null;
    res.status(201).json({id:result.invitation.id,expiresAt:result.invitation.expires_at,emailStatus,whatsappUrl});
  }catch(error){fail(res,error.message,error.message==='No autorizado'?403:400);}
});

router.put('/activities/:id/exclusions', async(req,res)=>{
  const { participantId, excludedParticipantIds=[] }=req.body;
  if(!Number.isInteger(Number(participantId))||!Array.isArray(excludedParticipantIds))return fail(res,'Exclusiones inválidas');
  try{await tx(async db=>{
    const a=await getActivity(db,req.params.id,{userId:req.userId},true);if(!a||a.status!=='draft'||a.type!=='secret_santa')throw new Error('El sorteo ya no admite cambios');
    const all=(await db.query('SELECT id,user_id FROM ActivityParticipants WHERE activity_id=$1',[a.id])).rows,ids=all.map(x=>x.id);
    const own=all.find(x=>x.user_id===req.userId)?.id;
    if(a.effective_owner!==req.userId&&Number(participantId)!==own)throw new Error('Solo puedes cambiar tus propias exclusiones');
    if(!ids.includes(Number(participantId))||excludedParticipantIds.some(x=>!ids.includes(Number(x))||Number(x)===Number(participantId)))throw new Error('Exclusión inválida');
    await db.query('DELETE FROM ActivityParticipantExclusions WHERE activity_id=$1 AND participant_id=$2',[a.id,participantId]);
    for(const id of new Set(excludedParticipantIds.map(Number)))await db.query('INSERT INTO ActivityParticipantExclusions(activity_id,participant_id,excluded_participant_id) VALUES($1,$2,$3)',[a.id,participantId,id]);
  });res.json({ok:true});}catch(error){fail(res,error.message);}
});

async function deliverAssignments(activityId, onlyFailed=false){
  const rows=(await pool.query(`SELECT n.id,n.channel,n.delivery_url,p.id participant_id,COALESCE(u.email,g.email) email,COALESCE(u.phone,g.phone) phone,COALESCE(u.name,g.name) participant_name,a.name,a.event_on,a.budget
    FROM Notifications n JOIN Activities a ON a.id=n.activity_id JOIN ActivityParticipants p ON p.id=n.participant_id
    LEFT JOIN Users u ON u.id=p.user_id LEFT JOIN Guests g ON g.id=p.guest_id
    WHERE n.activity_id=$1 AND n.status ${onlyFailed?"IN ('pending','failed')":"='pending'"}`,[activityId])).rows;
  const output=[];
  for(const row of rows){
    const decryptedUrl=decryptDeliveryUrl(row.delivery_url);
    if(row.channel==='whatsapp'){
      output.push(buildPreparedWhatsapp(row));
      await pool.query("UPDATE Notifications SET status='prepared',attempts=attempts+1,last_error=NULL WHERE id=$1",[row.id]);
    }else try{
      await sendSecretSantaEmail(row.email,{activityName:row.name,participantName:row.participant_name,eventOn:row.event_on,budget:row.budget,privateUrl:decryptedUrl||`${frontendUrl()}/actividades/${activityId}/privado`});
      await pool.query("UPDATE Notifications SET status='sent',attempts=attempts+1,sent_at=NOW(),last_error=NULL WHERE id=$1",[row.id]);
    }catch(error){await pool.query("UPDATE Notifications SET status='failed',attempts=attempts+1,last_error=$2 WHERE id=$1",[row.id,error.message.slice(0,500)]);if(row.phone)output.push(buildPreparedWhatsapp(row));}
  }
  return output;
}

router.post('/activities/:id/draw',async(req,res)=>{
  try{
    const result=await tx(async db=>{
      const a=await getActivity(db,req.params.id,{userId:req.userId},true);
      if(!a||a.effective_owner!==req.userId||a.status!=='draft'||!['secret_santa','raffle'].includes(a.type))throw new Error('Sorteo no permitido o ya realizado');
      const participants=(await db.query('SELECT id,user_id,guest_id FROM ActivityParticipants WHERE activity_id=$1 ORDER BY id',[a.id])).rows;
      if(a.type==='raffle'){
        const assigned=(await db.query('SELECT id,user_id,guest_id,number FROM ActivityParticipants WHERE activity_id=$1 AND number IS NOT NULL ORDER BY id',[a.id])).rows;
        if(!assigned.length)throw new Error('Asigna al menos un número antes del sorteo');
        const winner=assigned[crypto.randomInt(assigned.length)];await db.query('INSERT INTO ActivityParticipantWinners(activity_id,participant_id,number) VALUES($1,$2,$3)',[a.id,winner.id,winner.number]);await db.query("UPDATE Activities SET status='drawn' WHERE id=$1",[a.id]);return {...a,winner};
      }
      if(participants.length<2)throw new Error('Se necesitan al menos dos participantes');
      const exclusions=(await db.query('SELECT participant_id AS user_id,excluded_participant_id AS excluded_user_id FROM ActivityParticipantExclusions WHERE activity_id=$1',[a.id])).rows;
      const assignment=matching(participants.map(p=>p.id),exclusions);if(!assignment)throw new Error('Las exclusiones impiden un sorteo válido');
      for(const [from,to] of assignment)await db.query('UPDATE ActivityParticipants SET recipient_participant_id=$1 WHERE id=$2',[to,from]);
      for(const p of participants){
        const contact=(await db.query('SELECT u.email,u.phone AS user_phone,g.email AS guest_email,g.phone FROM ActivityParticipants p LEFT JOIN Users u ON u.id=p.user_id LEFT JOIN Guests g ON g.id=p.guest_id WHERE p.id=$1',[p.id])).rows[0];
        const channel=(contact.email||contact.guest_email)?'email':'whatsapp';let deliveryUrl=`${frontendUrl()}/actividades/${a.id}/privado`;
        if(p.guest_id){const raw=crypto.randomBytes(32).toString('hex');await db.query("UPDATE Invitations SET revoked_at=NOW() WHERE scope_type='activity' AND scope_id=$1 AND guest_id=$2 AND revoked_at IS NULL",[a.id,p.guest_id]);await db.query("INSERT INTO Invitations(scope_type,scope_id,guest_id,token_hash,expires_at,created_by) VALUES('activity',$1,$2,$3,NOW()+INTERVAL '7 days',$4)",[a.id,p.guest_id,hashToken(raw),req.userId]);deliveryUrl=`${frontendUrl()}/invitacion?token=${raw}&next=${encodeURIComponent(`/actividades/${a.id}/privado`)}`;}
        await db.query("INSERT INTO Notifications(activity_id,participant_id,kind,channel,idempotency_key,delivery_url) VALUES($1,$2,'secret_santa_assignment',$3,$4,$5)",[a.id,p.id,channel,`secret-santa:${a.id}:${p.id}`,encryptDeliveryUrl(deliveryUrl)]);
      }
      await db.query("UPDATE Activities SET status='drawn' WHERE id=$1",[a.id]);
      return a;
    });
    if(result.type==='raffle')return res.json({status:'drawn',winner:{participantId:result.winner.id,number:result.winner.number}});
    const whatsapp=await deliverAssignments(result.id);
    const notifications=(await pool.query('SELECT status,COUNT(*)::int count FROM Notifications WHERE activity_id=$1 GROUP BY status',[result.id])).rows;
    res.json({status:'drawn',notifications,whatsapp});
  }catch(error){fail(res,error.message);}
});

router.put('/activities/:id/numbers',async(req,res)=>{
  const assignments=req.body.assignments;
  if(!Array.isArray(assignments)||assignments.some(x=>!Number.isInteger(Number(x.participantId))||!Number.isInteger(Number(x.number))||Number(x.number)<0)||new Set(assignments.map(x=>Number(x.number))).size!==assignments.length)return fail(res,'Números inválidos o repetidos');
  try{await tx(async db=>{const a=await getActivity(db,req.params.id,{userId:req.userId},true);if(!a||a.effective_owner!==req.userId||a.type!=='raffle'||a.status!=='draft')throw new Error('No puedes cambiar los números');const ids=(await db.query('SELECT id FROM ActivityParticipants WHERE activity_id=$1',[a.id])).rows.map(x=>x.id);if(assignments.some(x=>!ids.includes(Number(x.participantId)))||new Set(assignments.map(x=>Number(x.participantId))).size!==assignments.length)throw new Error('Participantes inválidos');await db.query('UPDATE ActivityParticipants SET number=NULL WHERE activity_id=$1',[a.id]);for(const x of assignments)await db.query('UPDATE ActivityParticipants SET number=$1 WHERE id=$2',[Number(x.number),Number(x.participantId)]);});res.json({ok:true});}catch(error){fail(res,error.message);}
});

router.post('/activities/:id/notifications/retry',async(req,res)=>{
  const a=await getActivity(pool,req.params.id,{userId:req.userId});
  if(!a||a.effective_owner!==req.userId)return fail(res,'No autorizado',403);
  const whatsapp=await deliverAssignments(a.id,true);
  const notifications=(await pool.query('SELECT status,channel,COUNT(*)::int count FROM Notifications WHERE activity_id=$1 GROUP BY status,channel ORDER BY status,channel',[a.id])).rows;
  const failures=(await pool.query("SELECT last_error FROM Notifications WHERE activity_id=$1 AND status='failed'",[a.id])).rows;
  const testSenderRestricted=failures.some(({last_error})=>/testing emails|verify a domain|only send.*your own email/i.test(last_error||''));
  res.json({notifications,whatsapp,failedCount:failures.length,failureCode:testSenderRestricted?'resend_test_sender':failures.length?'email_provider_rejected':null});
});

router.post('/activities/:id/notifications/:notificationId/manual-sent',async(req,res)=>{
  const a=await getActivity(pool,req.params.id,{userId:req.userId});
  if(!a||a.effective_owner!==req.userId)return fail(res,'No autorizado',403);
  const updated=(await pool.query("UPDATE Notifications SET status='manual_sent',sent_at=NOW(),last_error=NULL WHERE id=$1 AND activity_id=$2 AND status IN ('prepared','failed') RETURNING id",[req.params.notificationId,a.id])).rows[0];
  if(!updated)return fail(res,'Aviso no encontrado o ya confirmado',404);
  res.json({ok:true});
});

router.post('/activities/:id/complete',async(req,res)=>{
  try{
    const result=await tx(async db=>{
      const a=await getActivity(db,req.params.id,{userId:req.userId},true);
      if(!a||a.effective_owner!==req.userId)throw new Error('No autorizado');
      if(!['secret_santa','raffle'].includes(a.type))throw new Error('Esta actividad se finaliza al conciliarla');
      if(a.status==='closed')return {status:'closed',completedAt:a.reconciled_at};
      if(a.status!=='drawn')throw new Error('Realiza el sorteo antes de finalizar la actividad');
      const completed=(await db.query("UPDATE Activities SET reconciled_at=NOW(),status='closed' WHERE id=$1 RETURNING reconciled_at",[a.id])).rows[0];
      await db.query("INSERT INTO AuditLog(actor_user_id,scope_type,scope_id,action,after_data) VALUES($1,'activity',$2,'activity_completed',$3)",[req.userId,a.id,JSON.stringify({status:'closed'})]);
      return {status:'closed',completedAt:completed.reconciled_at};
    });
    res.json(result);
  }catch(error){fail(res,error.message,error.message==='No autorizado'?403:400);}
});

router.post('/activities/:id/transactions',async(req,res)=>{
  const {kind,description,amount,receiptUrl=null}=req.body;
  if(!['income','cost','expense','adjustment'].includes(kind)||!String(description||'').trim()||!(Number(amount)>0))return fail(res,'Movimiento inválido');
  const a=await getActivity(pool,req.params.id,{userId:req.userId});if(!a||(!a.participant_manager&&a.effective_owner!==req.userId)||a.reconciled_at)return fail(res,'No puedes registrar este movimiento',403);
  const row=(await pool.query('INSERT INTO FundraisingTransactions(activity_id,kind,description,amount,receipt_url,recorded_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[a.id,kind,description.trim(),Number(amount),receiptUrl,req.userId])).rows[0];res.status(201).json(row);
});

router.post('/activities/:id/products',async(req,res)=>{
  const {name,unit='unidad',costPrice=0,salePrice=0,initialQuantity=0}=req.body;
  if(!String(name||'').trim()||[costPrice,salePrice,initialQuantity].some(x=>Number(x)<0))return fail(res,'Producto inválido');
  try{const row=await tx(async db=>{const a=await getActivity(db,req.params.id,{userId:req.userId},true);if(!a||(!a.participant_manager&&a.effective_owner!==req.userId)||a.reconciled_at||!['sale','bazaar','food'].includes(a.type))throw new Error('La actividad no admite inventario');const p=(await db.query('INSERT INTO InventoryProducts(activity_id,name,unit,cost_price,sale_price) VALUES($1,$2,$3,$4,$5) RETURNING *',[a.id,name.trim(),unit,Number(costPrice),Number(salePrice)])).rows[0];if(Number(initialQuantity)>0)await db.query("INSERT INTO InventoryMovements(product_id,kind,quantity,unit_price,note,recorded_by) VALUES($1,'initial',$2,$3,'Inventario inicial',$4)",[p.id,Number(initialQuantity),Number(costPrice),req.userId]);return p;});res.status(201).json(row);}catch(error){fail(res,error.message);}
});

router.post('/activities/:id/products/:productId/movements',async(req,res)=>{
  const {kind,quantity,unitPrice=null,note=null}=req.body;
  if(!['entry','sale','loss','adjustment'].includes(kind)||!Number(quantity))return fail(res,'Movimiento de inventario inválido');
  try{const row=await tx(async db=>{const a=await getActivity(db,req.params.id,{userId:req.userId},true);if(!a||(!a.participant_manager&&a.effective_owner!==req.userId)||a.reconciled_at)throw new Error('No autorizado');const p=(await db.query('SELECT * FROM InventoryProducts WHERE id=$1 AND activity_id=$2',[req.params.productId,a.id])).rows[0];if(!p)throw new Error('Producto no encontrado');const signed=['sale','loss'].includes(kind)?-Math.abs(Number(quantity)):Number(quantity);const stock=Number((await db.query('SELECT COALESCE(SUM(quantity),0) stock FROM InventoryMovements WHERE product_id=$1',[p.id])).rows[0].stock);if(stock+signed<0)throw new Error('No hay inventario suficiente');return (await db.query('INSERT INTO InventoryMovements(product_id,kind,quantity,unit_price,note,recorded_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[p.id,kind,signed,unitPrice,note,req.userId])).rows[0];});res.status(201).json(row);}catch(error){fail(res,error.message);}
});

router.post('/activities/:id/reconcile',async(req,res)=>{
  try{const result=await tx(async db=>{const a=await getActivity(db,req.params.id,{userId:req.userId},true);if(!a||a.effective_owner!==req.userId||a.reconciled_at)throw new Error('No puedes conciliar esta actividad');const openStock=(await db.query("SELECT COUNT(*)::int count FROM InventoryProducts p WHERE p.activity_id=$1 AND COALESCE((SELECT SUM(quantity) FROM InventoryMovements m WHERE m.product_id=p.id),0)<>0",[a.id])).rows[0].count;if(openStock)throw new Error('Concilia el inventario antes de cerrar');const t=(await db.query("SELECT COALESCE(SUM(CASE WHEN kind='income' THEN amount WHEN kind IN ('cost','expense') THEN -amount WHEN kind='adjustment' THEN amount ELSE 0 END),0) net FROM FundraisingTransactions WHERE activity_id=$1 AND reversed_transaction_id IS NULL",[a.id])).rows[0];if(a.natillera_id&&Number(t.net)!==0)await db.query("INSERT INTO NatilleraLedger(natillera_id,activity_id,kind,amount,description,recorded_by) VALUES($1,$2,'activity_profit',$3,$4,$5)",[a.natillera_id,a.id,t.net,`Utilidad de ${a.name}`,req.userId]);await db.query("UPDATE Activities SET reconciled_at=NOW(),status='closed' WHERE id=$1",[a.id]);return {net:Number(t.net),status:'closed'};});res.json(result);}catch(error){fail(res,error.message);}
});

export default router;
