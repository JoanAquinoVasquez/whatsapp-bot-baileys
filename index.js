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
const claimDir = path.join(controlDir, 'claims');
const responseDir = path.join(controlDir, 'responses');
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
fs.mkdirSync(requestDir, { recursive: true });
fs.mkdirSync(claimDir, { recursive: true });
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
                    if (error.code !== 'ENOENT') {
                        console.error(`Solicitud de control inválida (${file}):`, error.message);
                        fs.rmSync(requestPath, { force: true });
                    }
                    continue;
                }

                const waitConnected = request?.command === 'replay-pending-when-connected';
                if (request?.id !== file.slice(0, -5) || (!waitConnected && request.command !== 'replay-pending')) {
                    fs.rmSync(requestPath, { force: true });
                    continue;
                }

                // Move the request out of the inbox before doing any work. Keep the
                // worker PID and phase visible to the original CLI if PM2 restarts.
                let claimPath = path.join(claimDir, `${request.id}.${process.pid}.waiting.json`);
                try {
                    fs.renameSync(requestPath, claimPath);
                } catch (error) {
                    if (error.code === 'ENOENT') continue;
                    throw error;
                }

                const createdAt = Date.parse(request.createdAt);
                const seconds = request.waitConnectedSeconds;
                const validWait = Number.isFinite(createdAt) && Number.isInteger(seconds) && seconds >= 1 && seconds <= 120;
                const connectionDeadline = waitConnected && validWait ? Math.min(createdAt, Date.now()) + seconds * 1000 : undefined;

                const allBots = [...botInstances.values()];
                let activeBots = allBots.filter(bot => bot.isConnected);
                if (waitConnected) {
                    while (allBots.length && !activeBots.length && Date.now() < connectionDeadline) {
                        await wait(Math.min(250, Math.max(0, connectionDeadline - Date.now())));
                        activeBots = allBots.filter(bot => bot.isConnected);
                    }
                    if (!validWait || Date.now() >= connectionDeadline) activeBots = [];
                }

                const disconnectedBots = allBots.filter(bot => !bot.isConnected);
                if (request.dryRun !== true && activeBots.length) {
                    const dispatchPath = path.join(claimDir, `${request.id}.${process.pid}.sending.json`);
                    fs.renameSync(claimPath, dispatchPath);
                    claimPath = dispatchPath;
                }
                const sessions = await Promise.all(
                    activeBots.map(bot => bot.replayPendingMessages({
                        dryRun: request.dryRun === true,
                        limit: request.limit,
                        connectionDeadline,
                        requestId: waitConnected && request.dryRun !== true ? request.id : undefined
                    }))
                );
                const responsePath = path.join(responseDir, `${request.id}.json`);
                const tempPath = `${responsePath}.${process.pid}.tmp`;
                fs.writeFileSync(tempPath, JSON.stringify({
                    id: request.id,
                    dryRun: request.dryRun === true,
                    sessions,
                    disconnectedSessions: disconnectedBots.map(bot => bot.sessionId),
                    connectionWaitExpired: waitConnected && validWait && !activeBots.length ? seconds : undefined,
                    lastDisconnects: waitConnected ? disconnectedBots.map(bot => bot.lastConnectionClose).filter(Boolean) : undefined
                }));
                fs.renameSync(tempPath, responsePath);
                fs.rmSync(claimPath, { force: true });
            }
        } catch (error) {
            console.error('Error procesando la solicitud para mensajes pendientes:', error.message);
        } finally {
            processingControlRequest = false;
        }
    }, 1000).unref();
})();
