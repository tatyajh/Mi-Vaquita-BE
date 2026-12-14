import express from 'express';
import { jest } from '@jest/globals';
import request from 'supertest';
import communityRouter, { buildPreparedWhatsapp, encryptDeliveryUrl, decryptDeliveryUrl } from '../community.router.js';
import { rateLimit } from '../../middleware/rate-limit.middleware.js';
import { sendSecretSantaEmail, sendTransactionalEmail } from '../../services/email.service.js';

it('protege las actividades, recaudos e inventario independientes', async()=>{
  const app=express();app.use(express.json());app.use('/community',communityRouter);
  expect((await request(app).get('/community/activities')).status).toBe(401);
  expect((await request(app).post('/community/activities/1/transactions').send({})).status).toBe(401);
  expect((await request(app).put('/community/activities/1/numbers').send({assignments:[]})).status).toBe(401);
});

it('limita intentos repetidos por IP y ruta',async()=>{
  const app=express();app.post('/pin',rateLimit({max:2,windowMs:60_000}),(req,res)=>res.json({ok:true}));
  expect((await request(app).post('/pin')).status).toBe(200);
  expect((await request(app).post('/pin')).status).toBe(200);
  expect((await request(app).post('/pin')).status).toBe(429);
});

it('falla explícitamente si el proveedor de correo no está configurado',async()=>{
  const oldKey=process.env.RESEND_API_KEY,oldFrom=process.env.RESEND_FROM_EMAIL;
  delete process.env.RESEND_API_KEY;delete process.env.RESEND_FROM_EMAIL;
  await expect(sendTransactionalEmail({to:'persona@example.com',subject:'Prueba',html:'hola'})).rejects.toMatchObject({code:'EMAIL_NOT_CONFIGURED'});
  if(oldKey)process.env.RESEND_API_KEY=oldKey;if(oldFrom)process.env.RESEND_FROM_EMAIL=oldFrom;
});

it('conserva un enlace manual de WhatsApp utilizable después del sorteo',()=>{
  const plain='https://mi-vaquita.test/invitacion?token=privado',encrypted=encryptDeliveryUrl(plain,'secreto-prueba');
  expect(encrypted).not.toContain('token=');
  expect(decryptDeliveryUrl(encrypted,'secreto-prueba')).toBe(plain);
  const oldSecret=process.env.JWT_SECRET;process.env.JWT_SECRET='secreto-prueba';
  const result=buildPreparedWhatsapp({id:7,participant_id:9,phone:'+57 300 123 4567',name:'Navidad',participant_name:'Pedro',recipient_name:'Ana',delivery_url:encrypted});
  const shared = buildPreparedWhatsapp({
    id:8,participant_id:10,phone:'3001234567',name:'Navidad',participant_name:'Lucía',
    delivery_url:encryptDeliveryUrl('https://mi-vaquita.test/invitacion?token=otro','secreto-prueba'),
  });
  expect(new URL(shared.whatsappUrl).pathname).toBe(new URL(result.whatsappUrl).pathname);
  expect(new URL(shared.whatsappUrl).searchParams.get('text')).toContain('Para: Lucía');
  expect(decodeURIComponent(shared.whatsappUrl)).toContain('token=otro');
  if(oldSecret)process.env.JWT_SECRET=oldSecret;else delete process.env.JWT_SECRET;
  expect(result.notificationId).toBe(7);
  expect(result.whatsappUrl).toContain('https://wa.me/573001234567?text=');
  expect(result.participantName).toBe('Pedro');
  expect(new URL(result.whatsappUrl).searchParams.get('text')).toContain('Para: Pedro');
  expect(decodeURIComponent(result.whatsappUrl)).not.toContain('Ana');
  expect(decodeURIComponent(result.whatsappUrl)).toContain('entrega el enlace solo a la persona indicada');
  expect(decodeURIComponent(result.whatsappUrl)).toContain('token=privado');
});

it('identifica el correo del sorteo sin incluir la asignación privada', async () => {
  const send = jest.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true });
  const env = jest.replaceProperty(process, 'env', {
    ...process.env, RESEND_API_KEY: 'test-key', RESEND_FROM_EMAIL: 'prueba@example.test',
  });
  try {
    await sendSecretSantaEmail('familia@example.test', {
      activityName: 'Navidad',
      participantName: 'Pedro',
      recipientName: 'Ana',
      privateUrl: 'https://vaquichanchi.test/invitacion?token=privado',
    });
    const message = JSON.parse(send.mock.calls[0][1].body);
    expect(message.subject).toContain('Pedro');
    expect(message.html).toContain('Para: <strong>Pedro</strong>');
    expect(message.html).toContain('token=privado');
    expect(message.html).not.toContain('Ana');
  } finally {
    send.mockRestore();
    env.restore();
  }
});
