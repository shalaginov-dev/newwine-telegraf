import { Telegraf } from 'telegraf'
import { ProxyAgent } from 'proxy-agent'
import { logger } from '../utils/logger.js'
import 'dotenv/config'

const proxyUrl =
	process.env.ALL_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY
const agent = proxyUrl ? new ProxyAgent(proxyUrl) : undefined

if (agent && typeof agent.on === 'function') {
	agent.on('error', err => {
		logger.error('Proxy agent error:', {
			message: err.message,
			code: err.code,
		})
	})
}

const API_GAP_MS = 200
const MAX_RETRIES = 3

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export function isTransientTelegramError(err) {
	const message = err?.message || ''
	return (
		err?.name === 'FetchError' ||
		err?.code === 429 ||
		/proxy|socks|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket|CONNECT|handshake|network/i.test(
			message
		)
	)
}

export const bot = new Telegraf(process.env.BOT_TOKEN, {
	handlerTimeout: 90_000,
	telegram: {
		agent,
		attachmentAgent: agent,
		webhookReply: false,
	},
})

const originalCallApi = bot.telegram.callApi.bind(bot.telegram)
let queue = Promise.resolve()

bot.telegram.callApi = function queuedCallApi(method, payload, extra) {
	// Keep long-polling off the send queue so getUpdates is not stuck
	// behind hundreds of outgoing photos — but still retry proxy blips.
	if (method === 'getUpdates') {
		return callWithRetry(method, payload, extra)
	}

	const run = () => callWithRetry(method, payload, extra)
	const pending = queue.then(run, run)
	queue = pending.catch(() => {})
	return pending
}

async function callWithRetry(method, payload, extra) {
	let lastErr
	for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
		try {
			const result = await originalCallApi(method, payload, extra)
			if (method !== 'getUpdates') {
				await sleep(API_GAP_MS)
			}
			return result
		} catch (err) {
			lastErr = err
			if (!isTransientTelegramError(err) || attempt === MAX_RETRIES) {
				throw err
			}
			const retryAfterMs = Number(err?.parameters?.retry_after) * 1000
			const wait = retryAfterMs > 0 ? retryAfterMs : 1500 * attempt
			logger.warn('Telegram API retry', {
				method,
				attempt,
				wait,
				message: err.message,
				code: err.code,
			})
			await sleep(wait)
		}
	}
	throw lastErr
}
