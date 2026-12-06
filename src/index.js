import { startComposer } from './middleware/command/start.js'
import { stopComposer } from './middleware/command/stop.js'
import { errorHandler } from './middleware/errorHandler.js'
import { DailyMessage } from './service/dailyMessage.js'
import { linksComposer } from './middleware/command/links.js'
import { statsComposer } from './middleware/hears/stats.js'
import { detoxComposer } from './middleware/command/detox.js'
import { rateLimiter } from './middleware/rateLimiter.js'
import { prisma } from './connection/prisma.js'
import { bot, isTransientTelegramError } from './connection/token.js'
import { logger } from './utils/logger.js'

const dailyMessage = new DailyMessage()
let shuttingDown = false

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// Подключение обработчика ошибок
errorHandler(bot)

// Подключение всех middleware
bot.use(
	rateLimiter(),
	startComposer(),
	stopComposer(),
	linksComposer(),
	statsComposer(),
	detoxComposer()
)

// Запуск бота. Если Telegram/прокси недоступны в момент старта — не падаем,
// а повторяем с растущей паузой (5с, 10с ... до 60с). Нетранзиентные ошибки
// (неверный токен 401, второй экземпляр бота 409) по-прежнему роняют процесс.
async function launchWithRetry() {
	for (let attempt = 1; !shuttingDown; attempt++) {
		try {
			// bot.launch завершается только после остановки бота
			await bot.launch({ dropPendingUpdates: true }, () =>
				logger.info(`Подключено к Telegram как @${bot.botInfo?.username}`)
			)
			return
		} catch (error) {
			if (shuttingDown) return
			if (!isTransientTelegramError(error)) throw error
			const wait = Math.min(5_000 * attempt, 60_000)
			logger.warn('Telegram недоступен при старте, повтор', {
				attempt,
				wait,
				message: error.message,
				code: error.code,
			})
			await sleep(wait)
		}
	}
}

async function main() {
	try {
		await dailyMessage.start()
		logger.info('Dropping pending Telegram updates after restart.')
		await launchWithRetry()
	} catch (error) {
		logger.error('Ошибка запуска:', error)
		await prisma.$disconnect()
		process.exit(1)
	}
}

// Graceful shutdown для SIGINT и SIGTERM
const gracefulShutdown = async signal => {
	if (shuttingDown) return
	shuttingDown = true
	logger.info(`Получен сигнал ${signal}. Остановка бота...`)
	try {
		dailyMessage.stop()
		try {
			await bot.stop(signal) // Останавливаем Telegraf
			logger.info('Telegraf остановлен.')
		} catch (error) {
			// например «Bot is not running!», если выключаем во время ожидания повтора
			logger.warn('bot.stop:', { message: error.message })
		}
		await prisma.$disconnect() // Закрываем соединение с Prisma
		logger.info('Prisma отключён.')
		process.exit(0)
	} catch (error) {
		logger.error('Ошибка при завершении:', error)
		process.exit(1)
	}
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'))
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'))

process.on('unhandledRejection', reason => {
	const err = reason instanceof Error ? reason : new Error(String(reason))
	logger.error('Unhandled rejection:', {
		message: err.message,
		stack: err.stack,
	})
})

process.on('uncaughtException', err => {
	logger.error('Uncaught exception:', {
		message: err?.message,
		stack: err?.stack,
		code: err?.code,
	})
	if (!isTransientTelegramError(err)) {
		gracefulShutdown('uncaughtException')
	}
})

main()