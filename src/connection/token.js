import { Telegraf } from 'telegraf'
import { ProxyAgent } from 'proxy-agent'
import { logger } from '../utils/logger.js'
import 'dotenv/config'

const proxyUrl =
	process.env.ALL_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY


const maskProxy = url => url.replace(/\/\/[^@/]*@/, '//***@')

// Таймауты. Без них «замерший» прокси держит запрос вечно и бот молчит.
const POLL_TIMEOUT_MS = Number(process.env.TG_POLL_TIMEOUT_MS) || 65_000 // long polling = 50с + запас
const REQUEST_TIMEOUT_MS = Number(process.env.TG_REQUEST_TIMEOUT_MS) || 60_000
const SOCKET_IDLE_TIMEOUT_MS = 90_000 // должен быть больше 50с long polling

const agent = proxyUrl
	? new ProxyAgent({
			getProxyForUrl: () => proxyUrl,
			timeout: SOCKET_IDLE_TIMEOUT_MS,
	  })
	: undefined

if (proxyUrl) {
	logger.info(`Telegram через прокси: ${maskProxy(proxyUrl)}`)
} else {
	logger.warn('Прокси не задан (ALL_PROXY/HTTPS_PROXY/HTTP_PROXY) — прямое подключение.')
}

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

const apiRoot = process.env.TELEGRAM_API_ROOT // опционально: свой reverse-proxy к api.telegram.org

export const bot = new Telegraf(process.env.BOT_TOKEN, {
	handlerTimeout: 90_000,
	telegram: {
		agent,
		attachmentAgent: agent,
		webhookReply: false,
		...(apiRoot ? { apiRoot } : {}),
	},
})

const originalCallApi = bot.telegram.callApi.bind(bot.telegram)
let queue = Promise.resolve()

// Вызов с жёстким таймаутом. По таймауту бросаем FetchError (а не AbortError):
// Telegraf воспринимает AbortError как «бот остановлен» и выходит из polling,
// а FetchError — как сетевой сбой и повторяет getUpdates через 5 секунд.
function callWithTimeout(method, payload, extra) {
	const ms = method === 'getUpdates' ? POLL_TIMEOUT_MS : REQUEST_TIMEOUT_MS
	const controller = new AbortController()
	const outer = extra?.signal // сигнал остановки от Telegraf (bot.stop)
	let timedOut = false

	const timer = setTimeout(() => {
		timedOut = true
		controller.abort()
	}, ms)
	const onOuterAbort = () => controller.abort()
	if (outer) {
		if (outer.aborted) controller.abort()
		else outer.addEventListener('abort', onOuterAbort, { once: true })
	}

	return originalCallApi(method, payload, { ...extra, signal: controller.signal })
		.catch(err => {
			if (timedOut) {
				const timeoutErr = new Error(
					`Telegram request timed out after ${ms}ms (ETIMEDOUT, ${method})`
				)
				timeoutErr.name = 'FetchError'
				timeoutErr.code = 'ETIMEDOUT'
				throw timeoutErr
			}
			throw err
		})
		.finally(() => {
			clearTimeout(timer)
			outer?.removeEventListener('abort', onOuterAbort)
		})
}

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
			const result = await callWithTimeout(method, payload, extra)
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