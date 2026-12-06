import { logger } from '../utils/logger.js'
import { isTransientTelegramError } from '../connection/token.js'

export function errorHandler(bot) {
	bot.catch((err, ctx) => {
		const message = err?.message || String(err)
		logger.error(`Error while handling update ${ctx?.update?.update_id}:`, {
			message,
			code: err?.code,
			name: err?.name,
		})

		if (err?.code && err?.description) {
			if (err.code === 403) {
				logger.error('Bot was blocked by user:', {
					code: err.code,
					description: err.description,
				})
			} else if (err.code === 429) {
				logger.error('Rate limit exceeded:', {
					code: err.code,
					description: err.description,
					retryAfter: err.parameters?.retry_after,
				})
			} else {
				logger.error('Telegram API error:', {
					code: err.code,
					description: err.description,
				})
			}
			return
		}

		if (isTransientTelegramError(err) || /network/i.test(message)) {
			logger.error('Could not contact Telegram:', {
				message,
				code: err?.code,
			})
			return
		}

		logger.error('Unknown error:', {
			message,
			stack: err?.stack,
		})
	})
}
