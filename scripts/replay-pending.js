const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const projectDir = path.join(__dirname, '..');
const requestDir = path.join(projectDir, '.bot-control', 'requests');
const responseDir = path.join(projectDir, '.bot-control', 'responses');
const dryRun = process.argv.includes('--dry-run');
const limitArg = process.argv.slice(2).find(arg => arg === '--limit' || arg.startsWith('--limit='));
const limit = limitArg === undefined ? undefined : Number(limitArg.slice('--limit='.length));
const requestId = randomUUID();
const requestPath = path.join(requestDir, `${requestId}.json`);
const responsePath = path.join(responseDir, `${requestId}.json`);

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function main() {
    if (limitArg !== undefined && (!/^--limit=[1-9]\d*$/.test(limitArg) || !Number.isSafeInteger(limit))) {
        throw new Error('Usa --limit=N con un número entero positivo.');
    }
    fs.mkdirSync(requestDir, { recursive: true });
    fs.mkdirSync(responseDir, { recursive: true });
    fs.writeFileSync(requestPath, JSON.stringify({
        id: requestId,
        command: 'replay-pending',
        dryRun,
        limit,
        createdAt: new Date().toISOString()
    }));

    const timeoutAt = Date.now() + (15 * 60 * 1000);
    while (Date.now() < timeoutAt) {
        if (fs.existsSync(responsePath)) {
            const response = JSON.parse(fs.readFileSync(responsePath, 'utf8'));
            fs.unlinkSync(responsePath);

            console.log(dryRun ? 'Mensajes pendientes detectados:' : 'Resultado del envío:');
            if (!(response.sessions || []).length) {
                console.log('No hay sesiones conectadas para procesar.');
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
            return;
        }
        await wait(500);
    }

    if (fs.existsSync(requestPath)) fs.unlinkSync(requestPath);
    console.error('No hubo respuesta del bot. Confirma que PM2 tenga activo el proceso "index" en esta carpeta.');
    process.exitCode = 1;
}

main().catch(error => {
    console.error('No se pudo procesar la cola de mensajes pendientes:', error.message);
    process.exitCode = 1;
});
