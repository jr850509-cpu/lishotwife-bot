const TelegramBot = require('node-telegram-bot-api');
const { createClient } = require('@supabase/supabase-js');
const express = require('express');
const crypto = require('crypto');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;

// Variables de entorno
const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const ADMIN_ID = String(process.env.ADMIN_ID || '');

if (!TELEGRAM_TOKEN || !SUPABASE_URL || !SUPABASE_KEY) {
  console.error('Faltan variables obligatorias: TELEGRAM_BOT_TOKEN, SUPABASE_URL o SUPABASE_KEY');
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const bot = new TelegramBot(TELEGRAM_TOKEN, { polling: true });

let botUsername = null;
bot.getMe().then((me) => {
  botUsername = me.username;
  console.log(`Bot iniciado como @${botUsername}`);
}).catch((err) => {
  console.error('Error al obtener info del bot:', err.message);
});

bot.on('polling_error', (error) => {
  console.log('Error de Telegram (Polling):', error.code);
});

// Health check para Render / cron-job.org
app.get('/', (req, res) => {
  res.send('Bot VIP con Deep Linking y Supabase activo.');
});

// Generar código de acceso de un solo uso (solo ADMIN_ID)
bot.onText(/^\/generar(?:\s+(\d+))?$/i, async (msg, match) => {
  const userId = String(msg.from.id);
  const chatId = msg.chat.id;

  if (!ADMIN_ID || userId !== ADMIN_ID) {
    return bot.sendMessage(chatId, 'No tienes permisos para usar este comando.');
  }

  const days = Number(match?.[1]) > 0 ? Number(match[1]) : 30;
  const code = 'VIP-' + crypto.randomBytes(4).toString('hex').toUpperCase();

  try {
    const { error } = await supabase
      .from('access_keys')
      .insert([{
        code,
        days,
        used: false,
        created_at: new Date().toISOString()
      }]);

    if (error) throw error;

    const deepLink = botUsername
      ? `https://t.me/${botUsername}?start=${code}`
      : `Código: ${code} (envía /start ${code})`;

    await bot.sendMessage(
      chatId,
      `Código generado (${days} días):\n\`${code}\`\n\nEnlace de canje:\n${deepLink}`,
      { parse_mode: 'Markdown' }
    );
  } catch (err) {
    console.error('Error en /generar:', err.message || err);
    await bot.sendMessage(chatId, 'Error al guardar el código en Supabase.');
  }
});

// Canje por Deep Linking (/start o /start CODIGO)
bot.onText(/^\/start(?:@\w+)?(?:\s+([A-Za-z0-9_-]+))?$/i, async (msg, match) => {
  const chatId = msg.chat.id;
  const userId = String(msg.from.id);
  const code = match?.[1]?.trim();

  if (!code) {
    return bot.sendMessage(
      chatId,
      'Hola. Para activar tu acceso VIP, solicita tu enlace o código de acceso al administrador y envíalo como `/start CODIGO`.',
      { parse_mode: 'Markdown' }
    );
  }

  try {
    const { data: keyRow, error: keyErr } = await supabase
      .from('access_keys')
      .select('*')
      .eq('code', code)
      .single();

    if (keyErr || !keyRow) {
      return bot.sendMessage(chatId, 'Ese código no existe o no es válido.');
    }

    if (keyRow.used) {
      return bot.sendMessage(chatId, 'Ese código ya fue utilizado.');
    }

    const days = Number(keyRow.days) || 30;
    const now = Date.now();

    const { data: existingSub } = await supabase
      .from('subscribers')
      .select('*')
      .eq('user_id', userId)
      .single();

    const baseTime = existingSub?.expires_at && new Date(existingSub.expires_at).getTime() > now
      ? new Date(existingSub.expires_at).getTime()
      : now;

    const newExpiresAt = new Date(baseTime + days * 24 * 60 * 60 * 1000).toISOString();

    const { error: markErr } = await supabase
      .from('access_keys')
      .update({
        used: true,
        used_by: userId,
        used_at: new Date(now).toISOString()
      })
      .eq('code', code);

    if (markErr) throw markErr;

    const { error: subErr } = await supabase
      .from('subscribers')
      .upsert([{
        user_id: userId,
        username: msg.from.username || null,
        expires_at: newExpiresAt,
        updated_at: new Date(now).toISOString()
      }], { onConflict: 'user_id' });

    if (subErr) throw subErr;

    let inviteMessage = `Acceso activado hasta ${new Date(newExpiresAt).toLocaleDateString('es-MX')}.`;

    if (TELEGRAM_CHAT_ID) {
      try {
        await bot.unbanChatMember(TELEGRAM_CHAT_ID, Number(userId));
      } catch (_) {}

      const invite = await bot.createChatInviteLink(TELEGRAM_CHAT_ID, {
        member_limit: 1,
        expire_date: Math.floor(Date.now() / 1000) + 86400
      });

      inviteMessage =
        `¡Acceso VIP activado! Válido hasta ${new Date(newExpiresAt).toLocaleDateString('es-MX')}.\n\n` +
        `Entra al grupo con este enlace de un solo uso:\n${invite.invite_link}`;
    }

    await bot.sendMessage(chatId, inviteMessage);
  } catch (err) {
    console.error('Error en /start:', err.message || err);
    await bot.sendMessage(chatId, 'Ocurrió un error al validar tu código. Intenta de nuevo.');
  }
});

// Limpieza de vencidos (para llamar desde cron-job.org o manualmente)
async function cleanupExpiredSubscribers() {
  if (!TELEGRAM_CHAT_ID) return { removed: 0 };

  const nowIso = new Date().toISOString();
  const { data: expired, error } = await supabase
    .from('subscribers')
    .select('*')
    .lte('expires_at', nowIso);

  if (error || !expired?.length) return { removed: 0 };

  let removed = 0;
  for (const sub of expired) {
    try {
      await bot.banChatMember(TELEGRAM_CHAT_ID, Number(sub.user_id));
      await bot.unbanChatMember(TELEGRAM_CHAT_ID, Number(sub.user_id));
      await bot.sendMessage(
        sub.user_id,
        'Tu acceso VIP ha vencido. Si deseas renovar, solicita un nuevo código al administrador.'
      );
    } catch (err) {
      console.error(`Error al expirar ${sub.user_id}:`, err.message || err);
    }

    await supabase.from('subscribers').delete().eq('user_id', sub.user_id);
    removed++;
  }

  return { removed };
}

app.get('/cleanup', async (req, res) => {
  try {
    const result = await cleanupExpiredSubscribers();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

setInterval(() => {
  cleanupExpiredSubscribers().catch((err) => console.error('Error en limpieza:', err.message));
}, 60 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`Servidor corriendo en el puerto ${PORT}`);
});
