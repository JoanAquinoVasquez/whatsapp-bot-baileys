const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const projectDir = path.join(__dirname, '..');
const requestDir = path.join(projectDir, '.bot-control', 'requests');
const claimDir = path.join(projectDir, '.bot-control', 'claims');
const responseDir = path.join(projectDir, '.bot-control', 'responses');
const dryRun = process.argv.includes('--dry-run');
const limitArg = process.argv.slice(2).find(arg => arg === '--limit' || arg.startsWith('--limit='));
const limit = limitArg === undefined ? undefined : Number(limitArg.slice('--limit='.length));
const waitArg = process.argv.slice(2).find(arg => arg === '--wait-connected' || arg.startsWith('--wait-connected='));
const waitConnectedSeconds = waitArg === undefined ? undefined : Number(waitArg.slice('--wait-connected='.length));
const requestId = randomUUID();
const requestPath = path.join(requestDir, `${requestId}.json`);
const responsePath = path.join(responseDir, `${requestId}.json`);

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function stoppedWorkerPhase(onDispatch) {
    const prefix = `${requestId}.`;
    for (const file of fs.readdirSync(claimDir)) {
        if (!file.startsWith(prefix)) continue;
        const match = /^([1-9]\d*)\.(waiting|sending)\.json$/.exec(file.slice(prefix.length));
        if (!match) continue;

        const pid = Number(match[1]);
        if (!Number.isInteger(pid) || pid > 2147483647) continue;
        try {
            process.kill(pid, 0);
            if (match[2] === 'sending') onDispatch();
        } catch (error) {
            if (error.code !== 'ESRCH') continue;

            // The claim may have moved to a new phase or published a response
            // since readdirSync. Check both before reporting a lost worker.
            const claimPath = path.join(claimDir, file);
            if (fs.existsSync(responsePath) || !fs.existsSync(claimPath)) continue;
            fs.rmSync(claimPath, { force: true });
            return match[2];
        }
    }
    return null;
}

async function main() {
    if (limitArg !== undefined && (!/^--limit=[1-9]\d*$/.test(limitArg) || !Number.isSafeInteger(limit))) {
        throw new Error('Usa --limit=N con un número entero positivo.');
    }
    if (waitArg !== undefined && (!/^--wait-connected=[1-9]\d*$/.test(waitArg) || !Number.isInteger(waitConnectedSeconds) || waitConnectedSeconds > 120)) {
        throw new Error('Usa --wait-connected=N con un número entero de 1 a 120 segundos.');
    }
    fs.mkdirSync(requestDir, { recursive: true });
    fs.mkdirSync(claimDir, { recursive: true });
    fs.mkdirSync(responseDir, { recursive: true });
    const tempPath = `${requestPath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify({
        id: requestId,
        command: waitArg === undefined ? 'replay-pending' : 'replay-pending-when-connected',
        dryRun,
        limit,
        waitConnectedSeconds,
        createdAt: new Date().toISOString()
    }), { mode: 0o600 });
    fs.renameSync(tempPath, requestPath);

    if (waitArg !== undefined) console.log(`Esperando hasta ${waitConnectedSeconds} segundos a que se conecte una sesión.`);

    const timeoutAt = Date.now() + (15 * 60 * 1000);
    let dispatchAnnounced = false;
    while (Date.now() < timeoutAt) {
        if (fs.existsSync(responsePath)) {
            const response = JSON.parse(fs.readFileSync(responsePath, 'utf8'));
            fs.unlinkSync(responsePath);

            console.log(dryRun ? 'Mensajes pendientes detectados:' : 'Resultado del envío:');
            if (!(response.sessions || []).length) {
                if (response.connectionWaitExpired) {
                    console.log(`Terminó la espera de ${response.connectionWaitExpired} segundos sin procesar ninguna sesión.`);
                } else {
                    console.log('No hay sesiones conectadas para procesar.');
                }
            }
            for (const session of response.sessions || []) {
                console.log(
                    `${session.sessionId}: pendientes=${session.pending}, enviados=${session.sent}, ` +
                    `omitidos=${session.skipped}, fallidos=${session.failed}, restantes=${session.remaining ?? session.pending}` +
                    (session.selected === undefined ? '' : `, seleccionados=${session.selected}`)
                );
                if (session.error) console.error(`  ${session.error}`);
            }
            if ((response.disconnectedSessions || []).length) {
                console.log(`Sesiones desconectadas omitidas: ${response.disconnectedSessions.join(', ')}`);
            }
            for (const close of response.lastDisconnects || []) {
                console.log(`Último cierre de ${close.sessionId}: código ${close.code ?? 'desconocido'}, ${close.at}.`);
            }
            return;
        }

        const stoppedAt = stoppedWorkerPhase(() => {
            if (dispatchAnnounced) return;
            dispatchAnnounced = true;
            console.log('La sesión conectó. El bot está preparando la respuesta.');
        });
        if (stoppedAt) {
            if (dryRun) {
                console.error('El proceso del bot se detuvo antes de devolver el resultado de la simulación.');
            } else if (stoppedAt === 'waiting') {
                console.error('El proceso del bot se detuvo antes de iniciar el envío. Esta solicitud no se ejecutará de nuevo.');
            } else {
                console.error('El proceso del bot se detuvo durante el envío. No sabemos si se entregó. Revisa WhatsApp antes de repetirlo.');
            }
            process.exitCode = 1;
            return;
        }
        await wait(500);
    }

    try {
        fs.unlinkSync(requestPath);
        console.error('El bot no tomó la solicitud. Confirma que PM2 tenga activo "index" en esta carpeta.');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        console.error(dryRun
            ? 'No se recibió el resultado de la simulación.'
            : 'No se recibió el resultado del envío. Revisa WhatsApp antes de volver a ejecutarlo.');
    }
    process.exitCode = 1;
}

main().catch(error => {
    console.error('No se pudo procesar la cola de mensajes pendientes:', error.message);
    process.exitCode = 1;
});
