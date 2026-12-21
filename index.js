import { Telegraf } from 'telegraf'
import https from 'https'
import fs from 'fs'
import path from 'path'
import { pipeline } from 'stream/promises'
import { imageToText } from '@shanto-kumar/image-to-text-convert'
import { message } from 'telegraf/filters'

// Uses BOT_TOKEN from the environment if set, otherwise the token below.
// After you revoke the old token in @BotFather, just set BOT_TOKEN and delete the fallback.
const BOT_TOKEN = process.env.BOT_TOKEN ?? '9289640594:AAF5ag2YWvQsPHeIPhCz-pzxSRZikUssKF4'

// How many receipts are OCR'd at the same time. Everything else is unlimited.
// Raise it if your server has spare CPU/RAM, lower it if the server struggles.
const MAX_PARALLEL_OCR = Number(process.env.OCR_CONCURRENCY) || 3

const bot = new Telegraf(BOT_TOKEN)

const regex = /(?:ETB\s*(?<![\w.,])(?=(?:\D*\d){1,10}(?![\d,]))\d[\d,]*(?:\.\d+)?|\b(?=(?:\D*\d){1,10}(?![\d,]))\d[\d,]*(?:\.\d+)?\s*ETB)|(?<![\w.,])(?=(?:\D*\d){1,10}(?![\d,]))\d{1,3}(?:,\d{3})+(?:\.\d+)?(?![\w.,])/g

const PHOTO_DIR = './photos'
fs.mkdirSync(PHOTO_DIR, { recursive: true })

const esc = (s = '') => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))

// Clickable mention of a member (shows their name and notifies them).
// Messages that use it must be sent with { parse_mode: 'HTML' }.
const mention = (user) =>
  user ? `<a href="tg://user?id=${user.id}">${esc(user.first_name ?? 'አባል')}</a>` : ''

// ---------------------------------------------------------------------------
// Concurrency helper: runs at most `max` async jobs at once, queues the rest.
// ---------------------------------------------------------------------------
function createLimiter(max) {
  let active = 0
  const waiting = []

  const next = () => {
    if (active >= max || waiting.length === 0) return
    active++
    const { fn, resolve, reject } = waiting.shift()
    fn()
      .then(resolve, reject)
      .finally(() => {
        active--
        next()
      })
  }

  return (fn) =>
    new Promise((resolve, reject) => {
      waiting.push({ fn, resolve, reject })
      next()
    })
}

const limitOCR = createLimiter(MAX_PARALLEL_OCR)

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function extractPaidCash(matches) {
  // returns the biggest number found
  let paidAmount = 0
  for (const match of matches) {
    const n = parseFloat(match.replace(/,/g, '').replace('ETB', ''))
    if (!Number.isNaN(n) && n > paidAmount) paidAmount = n
  }
  return paidAmount
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          return reject(new Error(`Download failed: HTTP ${res.statusCode}`))
        }
        pipeline(res, fs.createWriteStream(dest)).then(resolve, reject)
      })
      .on('error', reject)
  })
}

// ---------------------------------------------------------------------------
// Debugging + error handling
// ---------------------------------------------------------------------------
bot.use((ctx, next) => {
  console.log('update:', ctx.updateType, JSON.stringify(ctx.update).slice(0, 300))
  return next()
})
bot.catch((err) => console.error('Bot error:', err))
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err))

// ---------------------------------------------------------------------------
// Welcome messages (avoids double-welcoming when both update types arrive)
// ---------------------------------------------------------------------------
const recentlyWelcomed = new Map()

async function welcome(ctx, user) {
  if (user.is_bot) return
  const now = Date.now()
  const key = `${ctx.chat.id}:${user.id}`
  if (now - (recentlyWelcomed.get(key) ?? 0) < 60_000) return
  recentlyWelcomed.set(key, now)

  // keep the map from growing forever
  if (recentlyWelcomed.size > 1000) {
    for (const [k, t] of recentlyWelcomed) if (now - t > 60_000) recentlyWelcomed.delete(k)
  }

  try {
    await ctx.reply(
      `እንኳን ወደ ቤተ-ሚካኤል በጎ አድራጎት ድርጅት በደህና መጡ ${mention(user)}!`,
      { parse_mode: 'HTML' }
    )
  } catch (e) {
    console.error('welcome failed:', e)
  }
}

bot.on(message('new_chat_members'), async (ctx) => {
  console.log('new member joined', ctx.message.new_chat_members.map((m) => m.id))
  // welcome everyone in parallel
  await Promise.all(ctx.message.new_chat_members.map((user) => welcome(ctx, user)))
})

// Only fires if the bot is an admin AND 'chat_member' is in allowedUpdates below
bot.on('chat_member', async (ctx) => {
  const { old_chat_member: o, new_chat_member: n } = ctx.chatMember
  const wasOut = ['left', 'kicked'].includes(o.status)
  const isIn = ['member', 'administrator'].includes(n.status)
  if (wasOut && isIn) await welcome(ctx, n.user)
})

bot.start((ctx) =>
  ctx.sendMessage(
    `ውድ ${mention(ctx.from)}፣ እንኳን ወደ በተ-ሚካኤል በጎ አድራጎት ድርጅት በደህና መጡ።`,
    { parse_mode: 'HTML' }
  )
)

// ---------------------------------------------------------------------------
// Receipts: each photo is handled as its own independent job
// ---------------------------------------------------------------------------
async function processReceipt(ctx) {
  const chatId = ctx.chat.id
  const who = mention(ctx.from) // the member who sent this receipt
  const photos = ctx.message.photo
  const fileID = photos[photos.length - 1].file_id // largest size
  const fullFilePath = path.join(PHOTO_DIR, `${fileID}.png`)

  // fire the "please wait" message without blocking the rest of the job
  ctx.telegram
    .sendMessage(
      chatId,
      `ውድ የቤተ-ሚካኤል በጎ አድራጎት ድርጅት አባላችን ${who} ትእዛዞ እየተስተናገደሎት ነው ትንሽ ይጠብቁን።`,
      { parse_mode: 'HTML' }
    )
    .catch((e) => console.error('wait message failed:', e))

  try {
    const link = await ctx.telegram.getFileLink(fileID)
    await download(link, fullFilePath)

    // OCR is the heavy part, so only a few run at the same time; the rest wait in the queue
    const text = await limitOCR(async () => {
      const buf = await fs.promises.readFile(fullFilePath)
      const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
      return imageToText(arrayBuffer)
    })

    const preResults = String(text ?? '').match(regex)
    console.log(preResults)

    if (preResults != null) {
      const paidAmount = extractPaidCash(Array.from(preResults))
      await ctx.telegram.sendMessage(
        chatId,
        `${who}፣ የከፈሉት ገንዘብ ብር <b>${paidAmount.toLocaleString()} ETB</b> ለቤተ ሚካኤል በጎ አድራጎት ገቢ ተድርጉአል።  የቅዱስ ሚካኤል በረከት ይድረስዎ።`,
        { parse_mode: 'HTML' }
      )
    } else {
      await ctx.telegram.sendMessage(
        chatId,
        `${who}፣ ያስገቡትን ገንዘብ የሰው ሰራሽ አስተውሎታችን ሊያገኘው ባለመቻሉ ለዋናው ቢሮዋችን ተላልፏል።`,
        { parse_mode: 'HTML' }
      )
    }
  } catch (err) {
    console.error('Receipt processing failed:', err)
    ctx.telegram
      .sendMessage(chatId, `${who}፣ ይቅርታ፣ ስህተት ተፈጥሯል። እባክዎ እንደገና ይሞክሩ።`, {
        parse_mode: 'HTML',
      })
      .catch(() => {})
  }
}

bot.on('message', (ctx) => {
  if (ctx.message.photo) {
    // Not awaited on purpose: runs in the background so other updates keep flowing.
    processReceipt(ctx)
    return
  }
})

bot
  .launch({ allowedUpdates: ['message', 'chat_member'] }, () => console.log('bot started'))
  .catch((err) => {
    console.error('Launch failed:', err)
    process.exit(1)
  })

process.once('SIGINT', () => bot.stop('SIGINT'))
process.once('SIGTERM', () => bot.stop('SIGTERM'))