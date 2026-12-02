// Polyfill for Node 16 compatibility (ensuring crypto is available globally)
if (!global.crypto) {
    global.crypto = require('crypto').webcrypto || require('crypto');
}

require('dotenv').config();
const ApiService = require('./src/Services/ApiService');
const BotInstance = require('./src/Core/BotInstance');
const fs = require('fs');
const path = require('path');

// 1. Configuración de Sesiones
const tokens = {
    'session-1': process.env.FIRST_NUMBER,
    'session-2': process.env.SECOND_NUMBER
};
const configuredSessions = process.env.BAILEYS_SESSIONS
    ? new Set(process.env.BAILEYS_SESSIONS.split(',').map(id => id.trim()).filter(Boolean))
    : null;

// 2. Punto de entrada (Inicie el bot)
const botStartTime = Math.floor(Date.now() / 1000);

// Inyectamos las dependencias necesarias
const apiService = new ApiService(process.env.BACKEND_URL, process.env.CHATBOT_TOKEN);
const botInstances = new Map();
const controlDir = path.join(__dirname, '.bot-control');
const requestDir = path.join(controlDir, 'requests');
const responseDir = path.join(controlDir, 'responses');
fs.mkdirSync(requestDir, { recursive: true });
fs.mkdirSync(responseDir, { recursive: true });

console.log('🚀 Iniciando orquestador de bots de WhatsApp (BAILEYS EDITION)...');

// Iniciamos cada bot independientemente
(async () => {
    for (const [sessionId, number] of Object.entries(tokens)) {
        if (configuredSessions && !configuredSessions.has(sessionId)) continue;
        const bot = new BotInstance(sessionId, number, apiService, botStartTime);
        botInstances.set(sessionId, bot);
        await bot.initialize();
    }

    let processingControlRequest = false;
    setInterval(async () => {
        if (processingControlRequest) return;
        processingControlRequest = true;

        try {
            const requests = fs.readdirSync(requestDir).filter(file => file.endsWith('.json'));
            for (const file of requests) {
                const requestPath = path.join(requestDir, file);
                let request;
                try {
                    request = JSON.parse(fs.readFileSync(requestPath, 'utf8'));
                } catch (error) {
                    console.error(`Solicitud de control inválida (${file}):`, error.message);
                    fs.unlinkSync(requestPath);
                    continue;
                }

                if (request.command !== 'replay-pending') {
                    fs.unlinkSync(requestPath);
                    continue;
                }

                const allBots = [...botInstances.values()];
                const activeBots = allBots.filter(bot => bot.isConnected);
                const sessions = await Promise.all(
                    activeBots.map(bot => bot.replayPendingMessages({ dryRun: request.dryRun === true, limit: request.limit }))
                );
                const responsePath = path.join(responseDir, `${request.id}.json`);
                const tempPath = `${responsePath}.${process.pid}.tmp`;
                fs.writeFileSync(tempPath, JSON.stringify({
                    id: request.id,
                    dryRun: request.dryRun === true,
                    sessions,
                    disconnectedSessions: allBots.filter(bot => !bot.isConnected).map(bot => bot.sessionId)
                }));
                fs.renameSync(tempPath, responsePath);
                fs.rmSync(requestPath, { force: true });
            }
        } catch (error) {
            console.error('Error procesando la solicitud para mensajes pendientes:', error.message);
        } finally {
            processingControlRequest = false;
        }
    }, 1000).unref();
})();
