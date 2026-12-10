const TelegramBot = require('node-telegram-bot-api');
const { MercadoPagoConfig, Preference, Payment } = require('mercadopago');
const express = require('express');
const fs = require('fs');
const path = require('path');

// Configuración del servidor Express para Render
const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'subscribers.json');

// Credenciales y Tokens
const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '8643196780:AAFebIUz869JdePz5XkqnVe2FE2V38UsmIk';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const SERVER_URL = process.env.SERVER_URL || 'https://lishotwife-bot.onrender.com';

// Inicializar Bot de Telegram (con manejo de errores para evitar caídas)
const bot = new TelegramBot(TELEGRAM_TOKEN, { polling: true });

bot.on('polling_error', (error) => {
  console.log('Error de Telegram (Polling):', error.code);
});

// Inicializar cliente de Mercado Pago
const client = new MercadoPagoConfig({
  accessToken: process.env.MP_ACCESS_TOKEN || 'APP_USR-tu-token-aqui'
});

const preferenceClient = new Preference(client);
const paymentClient = new Payment(client);

// Funciones simples para leer y guardar vencimientos en disco
function loadSubscribers() {
  try {
    if (!fs.existsSync(DB_FILE)) {
      fs.writeFileSync(DB_FILE, JSON.stringify({}, null, 2));
      return {};
    }
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    return JSON.parse(raw || '{}');
  } catch (err) {
    console.error('Error leyendo subscribers.json:', err.message);
    return {};
  }
}

function saveSubscribers(data) {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('Error guardando subscribers.json:', err.message);
  }
}

// Ruta de prueba para el navegador (Health Check de Render)
app.get('/', (req, res) => {
  res.send('Bot de Telegram y Webhook de Mercado Pago funcionando correctamente.');
});

// Escuchador seguro para el comando /start (Checkout Pro - Pago único 30 días)
bot.onText(/^\/start$/i, async (msg) => {
  const chatId = msg.chat.id;
  const userName = msg.from.first_name || 'Amigo(a)';

  try {
    const preferenceData = {
      body: {
        items: [
          {
            title: 'Acceso VIP Mensual (30 días) - Lishotwife',
            quantity: 1,
            unit_price: 107,
            currency_id: 'MXN'
          }
        ],
        external_reference: String(chatId),
        back_urls: {
          success: `${SERVER_URL}`,
          failure: `${SERVER_URL}`,
          pending: `${SERVER_URL}`
        },
        notification_url: `${SERVER_URL}/webhook`
      }
    };

    const response = await preferenceClient.create({ body: preferenceData.body });
    const paymentUrl = response.init_point;

    const welcomeMessage =
      `¡Hola, ${userName}! 🤖 Bienvenid(a).\n\n` +
      `Para acceder al contenido exclusivo y al grupo privado por 30 días, realiza tu pago de $107 MXN (puedes pagar con tarjeta, transferencia o efectivo sin necesidad de cuenta de Mercado Pago).\n\n` +
      `Haz clic en el siguiente enlace seguro para pagar:\n${paymentUrl}`;

    await bot.sendMessage(chatId, welcomeMessage);
  } catch (error) {
    console.error('Error al generar el link de pago:', error.message || error);
    await bot.sendMessage(
      chatId,
      'Ocurrió un error al conectar con la pasarela de pagos. Por favor, intenta de nuevo en un momento.'
    );
  }
});

// Endpoint para recibir Webhooks de Mercado Pago
app.post('/webhook', async (req, res) => {
  try {
    const event = req.body || {};
    const topic = event.type || event.topic;
    const paymentId =
      event?.data?.id ||
      req.query?.['data.id'] ||
      (event.resource && /^\d+$/.test(String(event.resource)) ? String(event.resource) : null);

    if (topic === 'payment' && paymentId) {
      const payment = await paymentClient.get({ id: paymentId });
      const status = payment?.status;
      const chatId = payment?.external_reference;

      if (status === 'approved' && chatId) {
        const subs = loadSubscribers();
        const now = Date.now();
        const currentExp = subs[String(chatId)]?.expiresAt && subs[String(chatId)].expiresAt > now
          ? subs[String(chatId)].expiresAt
          : now;
        const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
        const newExpiresAt = currentExp + thirtyDaysMs;

        subs[String(chatId)] = {
          paymentId: String(paymentId),
          expiresAt: newExpiresAt,
          updatedAt: new Date(now).toISOString()
        };
        saveSubscribers(subs);

        let inviteText = '¡Pago acreditado! Tu acceso VIP de 30 días ya está activo.';
        if (TELEGRAM_CHAT_ID) {
          try {
            await bot.unbanChatMember(TELEGRAM_CHAT_ID, Number(chatId));
          } catch (_) {}

          const inviteLink = await bot.createChatInviteLink(TELEGRAM_CHAT_ID, {
            member_limit: 1,
            expire_date: Math.floor(Date.now() / 1000) + 86400
          });
          inviteText =
            `¡Pago acreditado! 🎉 Tu acceso VIP es válido por 30 días (hasta ${new Date(newExpiresAt).toLocaleDateString('es-MX')}).\n\n` +
            `Entra al grupo privado con este enlace de un solo uso:\n${inviteLink.invite_link}`;
        }

        await bot.sendMessage(chatId, inviteText);
      }
    }

    res.status(200).send('Webhook procesado');
  } catch (error) {
    console.error('Error en webhook:', error.message || error);
    res.status(200).send('Webhook recibido');
  }
});

// Revisión cada hora para sacar del grupo a quienes cumplieron 30 días
setInterval(async () => {
  if (!TELEGRAM_CHAT_ID) return;
  const subs = loadSubscribers();
  const now = Date.now();
  let changed = false;

  for (const [userId, info] of Object.entries(subs)) {
    if (info && info.expiresAt && now >= info.expiresAt) {
      try {
        await bot.banChatMember(TELEGRAM_CHAT_ID, Number(userId));
        await bot.unbanChatMember(TELEGRAM_CHAT_ID, Number(userId));
        await bot.sendMessage(
          userId,
          'Tu acceso VIP de 30 días ha vencido. Si deseas renovar por otros 30 días, escribe /start para generar un nuevo enlace de pago.'
        );
      } catch (err) {
        console.error(`Error al expirar usuario ${userId}:`, err.message || err);
      }
      delete subs[userId];
      changed = true;
    }
  }

  if (changed) {
    saveSubscribers(subs);
  }
}, 60 * 60 * 1000);

// Iniciar servidor Express
app.listen(PORT, () => {
  console.log(`Servidor corriendo en el puerto ${PORT}`);
});
