const pino = require('pino');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const fs = require('fs');
const MessageStack = require('./MessageStack');
const PendingMessageQueue = require('./PendingMessageQueue');
const path = require('path');
const HISTORY_SETTLE_MS = 60_000;
const HISTORY_MESSAGE_LIMIT = 5;

class BotInstance {
    constructor(sessionId, number, apiService, botStartTime) {
        this.sessionId = sessionId;
        this.number = number;
        this.apiService = apiService;
        this.botStartTime = botStartTime;
        this.messageStack = new MessageStack(10000);
        this.authDir = path.join(__dirname, `../../sessions/${sessionId}`);
        this.mutedFile = path.join(__dirname, `../../muted-users.json`);
        this.mutedUsers = new Map();
        this.lidToJidMap = new Map();  // Mapa LID -> JID real (@s.whatsapp.net)
        this.pendingReplies = new Map(); // Mensajes pendientes de ACK para retry
        this.pendingMessageQueue = new PendingMessageQueue(sessionId);
        this.historyUnreadRemaining = new Map();
        this.historyRecoveryByChat = new Map();
        this.historyUnreadCounts = new Map();
        this.historyReadChats = new Set();
        this.historyRecoveryReady = false;
        this.historyRecoveryTargetReceived = false;
        this.historyRecoveryTimer = null;
        const recoveryMode = process.env.PENDING_HISTORY_MODE || (process.env.BAILEYS_FULL_HISTORY === 'true' ? 'full' : null);
        const captureHistory = recoveryMode === 'recent' || recoveryMode === 'full';
        const recoveryDate = process.env.PENDING_HISTORY_SINCE;
        const recoveryTimestamp = /^\d{4}-\d{2}-\d{2}$/.test(recoveryDate || '')
            ? Date.parse(`${recoveryDate}T00:00:00-05:00`)
            : NaN;
        const validRecoveryDate = Number.isFinite(recoveryTimestamp) &&
            new Date(recoveryTimestamp).toISOString().slice(0, 10) === recoveryDate;
        if (recoveryMode && !captureHistory && recoveryMode !== 'resume') {
            console.warn(`[${sessionId}] Recuperación histórica desactivada: PENDING_HISTORY_MODE debe ser recent, full o resume.`);
        } else if (captureHistory && !validRecoveryDate) {
            console.warn(`[${sessionId}] Recuperación histórica desactivada: PENDING_HISTORY_SINCE debe ser una fecha válida (AAAA-MM-DD).`);
        }
        this.historyRecoveryMode = recoveryMode === 'resume' || (captureHistory && validRecoveryDate) ? recoveryMode : null;
        this.historyRecoverySince = captureHistory && validRecoveryDate ? Math.floor(recoveryTimestamp / 1000) : null;
        this.isConnected = false;
        this.lastConnectionClose = null;
        this.isReplayingPending = false;
        this.lidMapFile = path.join(__dirname, `../../lid-map-${sessionId}.json`);
        this._loadMutedUsers();
        this._loadLidMap();
    }

    _loadMutedUsers() {
        try {
            if (fs.existsSync(this.mutedFile)) {
                const data = JSON.parse(fs.readFileSync(this.mutedFile, 'utf8'));
                this.mutedUsers = new Map(Object.entries(data));
            }
        } catch (e) {
            console.error('Error cargando usuarios silenciados:', e.message);
        }
    }

    _saveMutedUsers() {
        try {
            const data = Object.fromEntries(this.mutedUsers);
            fs.writeFileSync(this.mutedFile, JSON.stringify(data), 'utf8');
        } catch (e) {
            console.error('Error guardando usuarios silenciados:', e.message);
        }
    }

    _loadLidMap() {
        try {
            if (fs.existsSync(this.lidMapFile)) {
                const data = JSON.parse(fs.readFileSync(this.lidMapFile, 'utf8'));
                this.lidToJidMap = new Map(Object.entries(data));
                console.log(`📇 [${this.sessionId}] Mapa LID cargado: ${this.lidToJidMap.size} entradas`);
            }
        } catch (e) {
            console.error('Error cargando mapa LID:', e.message);
        }
    }

    _saveLidMap() {
        try {
            const data = Object.fromEntries(this.lidToJidMap);
            fs.writeFileSync(this.lidMapFile, JSON.stringify(data), 'utf8');
        } catch (e) {
            // Silencioso para no saturar logs
        }
    }

    _updateLidMapFromContacts(contacts) {
        let newEntries = 0;
        for (const contact of contacts) {
            const addresses = new Set([contact.id, contact.jid, contact.pnJid, contact.lid, contact.lidJid]
                .map(id => this._normalizePrivateJid(id)).filter(Boolean));
            const lids = [...addresses].filter(id => id.endsWith('@lid'));
            const numbers = [...addresses].filter(id => id.endsWith('@s.whatsapp.net'));
            if (lids.length !== 1 || numbers.length !== 1) continue;

            const [lid] = lids;
            const [jid] = numbers;
            const lidNum = lid.split('@')[0];
            if (this.lidToJidMap.get(lid) === jid && this.lidToJidMap.get(lidNum) === jid) continue;
            this.lidToJidMap.set(lid, jid);
            this.lidToJidMap.set(lidNum, jid);
            newEntries++;
        }
        if (newEntries > 0) {
            console.log(`📇 [${this.sessionId}] +${newEntries} mapeos LID->JID (Total: ${this.lidToJidMap.size})`);
            this._saveLidMap();
        }
    }

    // Helper para unificar IDs (LID vs JID) de forma inteligente
    _getCleanId(jid) {
        if (!jid) return 'unknown';

        // 1. Si es un LID, intentar buscar en nuestro mapa persistido primero
        if (jid.includes('@lid')) {
            if (this.lidToJidMap.has(jid)) {
                const resolved = this.lidToJidMap.get(jid);
                const resolvedId = resolved.split('@')[0].split(':')[0];
                console.log(`DEBUG _getCleanId: LID ${jid} resuelto via lidToJidMap -> ${resolvedId}`);
                return resolvedId;
            }
            const lidNum = jid.split('@')[0].split(':')[0];
            if (this.lidToJidMap.has(lidNum)) {
                const resolved = this.lidToJidMap.get(lidNum);
                const resolvedId = resolved.split('@')[0].split(':')[0];
                console.log(`DEBUG _getCleanId: LID ${jid} (num) resuelto via lidToJidMap -> ${resolvedId}`);
                return resolvedId;
            }
        }

        // 2. Limpieza estándar para JIDs y LIDs
        let [idPart] = jid.split('@');
        idPart = idPart.split(':')[0];

        return idPart;
    }

    // Resolver LID a JID real para enviar mensajes
    _resolveJidForSending(chatId) {
        if (!chatId || !chatId.includes('@lid')) {
            return chatId; // Ya es un JID normal
        }

        const lidNum = chatId.split('@')[0].split(':')[0];

        // 1. Buscar en nuestro mapa LID->JID persistido
        if (this.lidToJidMap.has(chatId)) {
            const resolved = this.lidToJidMap.get(chatId);
            console.log(`📱 LID resuelto via mapa: ${chatId} -> ${resolved}`);
            return resolved;
        }
        if (this.lidToJidMap.has(lidNum)) {
            const resolved = this.lidToJidMap.get(lidNum);
            console.log(`📱 LID resuelto via mapa (num): ${lidNum} -> ${resolved}`);
            return resolved;
        }

        // 2. Fallback: avisar que no se pudo resolver y retornar el ID original
        console.log(`⚠️ No se pudo resolver LID: ${chatId} - el mensaje podría no entregarse`);
        return chatId;
    }

    _isAdmin(cleanId) {
        const adminNumbersStr = process.env.ADMIN_NUMBERS || '';
        const adminNumbers = adminNumbersStr.split(',').map(n => n.trim());
        console.log(`🔍 [DEBUG _isAdmin] Verificando si ${cleanId} es administrador.`);
        console.log(`🔍 [DEBUG _isAdmin] Lista de admins configurados:`, adminNumbers);
        const isMatch = adminNumbers.some(adminNum => {
            if (!adminNum) return false;
            const match = cleanId === adminNum || cleanId.endsWith(adminNum);
            if (match) console.log(`   -> Match encontrado con: ${adminNum}`);
            return match;
        });
        console.log(`🔍 [DEBUG _isAdmin] Resultado para ${cleanId}: ${isMatch ? 'AUTORIZADO' : 'NO AUTORIZADO'}`);
        return isMatch;
    }

    async initialize() {
        console.log(`Cargando sesión desde: ${this.authDir}`);

        // Importación dinámica de Baileys para dar soporte a ESM en entorno CommonJS (Node 16)
        const {
            default: makeWASocket,
            useMultiFileAuthState,
            DisconnectReason,
            fetchLatestBaileysVersion,
            Browsers,
            normalizeMessageContent,
            proto
        } = await import('@whiskeysockets/baileys');
        this.normalizeHistoryMessage = normalizeMessageContent;

        const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
        const { version } = await fetchLatestBaileysVersion();

        const fullHistorySync = this.historyRecoveryMode === 'full' && !this.historyRecoveryReady;
        const historyTypes = proto.HistorySync.HistorySyncType;
        const recoveryTarget = this.historyRecoveryMode === 'recent' ? historyTypes.RECENT : historyTypes.FULL;
        this.sock = makeWASocket({
            version,
            logger: pino({ level: 'warn' }),
            printQRInTerminal: false,
            auth: state,
            // Baileys 6.7.23 advertises WEB_BROWSER with Ubuntu, even for desktop history sync.
            browser: fullHistorySync ? Browsers.ubuntu('Desktop') : ["Ubuntu", "Chrome", "20.0.04"],
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            syncFullHistory: fullHistorySync,
            // This runs before Baileys downloads or decompresses the batch.
            shouldSyncHistoryMessage: ({ syncType }) => {
                if (this.historyRecoveryMode === 'resume') return false;
                return this.historyRecoveryMode !== 'recent' ||
                    syncType !== proto.Message.HistorySyncNotification.HistorySyncType.FULL;
            }
        });

        this.sock.ev.on('creds.update', saveCreds);

        // === MAPEO LID -> JID: Escuchar sincronización de contactos ===
        this.sock.ev.on('contacts.set', ({ contacts }) => {
            console.log(`📇 [${this.sessionId}] contacts.set recibido (${contacts?.length || 0} contactos)`);
            if (contacts) this._updateLidMapFromContacts(contacts);
        });

        this.sock.ev.on('contacts.update', (updates) => {
            this._updateLidMapFromContacts(updates);
        });

        this.sock.ev.on('contacts.upsert', (contacts) => {
            this._updateLidMapFromContacts(contacts);
        });

        this.sock.ev.on('chats.phoneNumberShare', ({ lid, jid }) => {
            this._updateLidMapFromContacts([{ lid, jid }]);
        });

        // Capturar historial de mensajes (sync inicial)
        this.sock.ev.on('messaging-history.set', ({ contacts, chats, messages, isLatest, syncType, progress }) => {
            if (contacts && contacts.length) {
                console.log(`📇 [${this.sessionId}] messaging-history.set: ${contacts.length} contactos`);
                this._updateLidMapFromContacts(contacts);
            }
            if (this.historyRecoverySince !== null) {
                this._updateLidMapFromContacts(chats || []);
                const historyMessages = messages || [];
                const batchType = historyTypes[syncType] ?? syncType ?? 'sin tipo';
                if (this.historyRecoveryReady) {
                    if (historyMessages.length) {
                        console.warn(`[${this.sessionId}] Historial recibido después del cierre: tipo=${batchType}, mensajes=${historyMessages.length}.`);
                    }
                    return;
                }

                const unreadChats = this._captureHistoryUnreadCounts(chats || []);
                const { oldest, newest, privateMessages, inboundText } = this._collectRecoveryHistory(historyMessages);
                const date = timestamp => timestamp === null ? 'sin fecha' : new Date(timestamp * 1000).toISOString();
                console.log(`[${this.sessionId}] Lote de historial: tipo=${batchType}, progreso=${progress ?? '-'}, chats=${chats?.length || 0}, chats con no leídos=${unreadChats}, mensajes=${historyMessages.length}, privados en el intervalo=${privateMessages}, textos recibidos=${inboundText}, desde=${date(oldest)}, hasta=${date(newest)}.`);

                if (syncType === recoveryTarget && progress === 100 && !this.historyRecoveryTargetReceived) {
                    this.historyRecoveryTargetReceived = true;
                    console.log(`[${this.sessionId}] Historial ${batchType} al 100 %. Esperando los últimos mensajes de la sincronización.`);
                }
                this._scheduleRecoveryHistoryFinish();
            } else {
                this._queueUnreadHistoryMessages(chats || [], messages || [], isLatest === true);
            }
        });

        this.sock.ev.on('chats.update', updates => {
            // Positive values here are message increments, not history snapshots.
            const readChats = updates
                .filter(chat => chat.id && (chat.unreadCount === 0 || chat.unreadCount === null || chat.unreadCount === -1))
                .map(chat => chat.id);
            if (!readChats.length) return;

            if (this.historyRecoverySince !== null && !this.historyRecoveryReady) {
                for (const chatId of readChats) this.historyReadChats.add(chatId);
            }
            try {
                this.pendingMessageQueue.removeReadHistoryChats(readChats, id => this._historyChatKey(id));
            } catch (error) {
                console.error(`[${this.sessionId}] No se pudo actualizar la cola de mensajes no leídos:`, error.message);
            }
        });

        // === RETRY: Detectar error 463 en ACK y reintentar ===
        this.sock.ev.on('messages.update', (updates) => {
            for (const update of updates) {
                const msgId = update.key?.id;
                // status 0 o ERROR en Baileys puede indicar fallo de envío
                if (msgId && this.pendingReplies.has(msgId)) {
                    const status = update.update?.status;
                    // status: 1=pending, 2=sent/server, 3=delivered, 4=read, 0/5=error
                    if (status === 0 || status === 5) {
                        const pending = this.pendingReplies.get(msgId);
                        this.pendingReplies.delete(msgId);
                        console.log(`🔄 ACK error detectado para msg ${msgId}, reintentando con JID alternativo...`);
                        this._retryWithAlternativeJid(pending);
                    } else if (status >= 2) {
                        // Mensaje entregado correctamente, limpiar
                        this.pendingReplies.delete(msgId);
                    }
                }
            }
        });

        this.sock.ev.on('connection.update', (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                console.log(`\n=== ESCANEA ESTE QR PARA EL NÚMERO ${this.number} ===`);
                qrcodeTerminal.generate(qr, { small: true });

                // Generar versión HTML (Imagen perfecta)
                const fileName = `scan-me-${this.sessionId}.html`;
                const filePath = path.join(__dirname, `../../${fileName}`);
                QRCode.toDataURL(qr).then(url => {
                    const html = `<html><body style="display:flex;justify-content:center;align-items:center;height:100vh;margin:0;background:#f0f2f5;">
                        <div style="background:white;padding:20px;border-radius:15px;text-align:center;box-shadow:0 10px 25px rgba(0,0,0,0.1);font-family:sans-serif;">
                            <h2>Escanear para: ${this.number}</h2>
                            <img src="${url}" style="width:300px;height:300px;display:block;margin:10px auto;" />
                            <p style="color:#666;">Actualiza este archivo para ver un nuevo QR si expira.</p>
                        </div>
                    </body></html>`;
                    fs.writeFileSync(filePath, html);
                    console.log(`✅ QR generado en imagen: ${fileName} (Ábrelo con 'View' en cPanel)`);
                });
            }

            if (connection === 'close') {
                this.isConnected = false;
                clearTimeout(this.historyRecoveryTimer);
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                this.lastConnectionClose = { sessionId: this.sessionId, code: statusCode, at: new Date().toISOString() };
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
                console.log(`Conexión cerrada para la sesión ${this.sessionId}. Código: ${statusCode}. ¿Reconectando?: ${shouldReconnect}`);
                
                if (shouldReconnect) {
                    this.initialize();
                } else {
                    console.log(`⚠️ Sesión inválida o cerrada (Logged Out). Limpiando credenciales en: ${this.authDir}`);
                    try {
                        if (fs.existsSync(this.authDir)) {
                            fs.rmSync(this.authDir, { recursive: true, force: true });
                        }
                    } catch (err) {
                        console.error('Error al borrar la carpeta de sesión:', err.message);
                    }
                    console.log('🔄 Re-inicializando para generar un nuevo código QR...');
                    this.initialize();
                }
            } else if (connection === 'open') {
                this.isConnected = true;
                this._scheduleRecoveryHistoryFinish();
                console.log(`¡Bot conectado via Baileys para el número ${this.number}!`);
            }
        });

        this.sock.ev.on('messages.upsert', async (m) => this._handleMessages(m));
    }

    async _retryWithAlternativeJid(pending) {
        try {
            const { chatId, cleanId, text } = pending;
            const lidNum = chatId.split('@')[0].split(':')[0];

            // Si cleanId es igual al lidNum, no se pudo resolver un JID real de teléfono.
            // Enviar a cleanId@s.whatsapp.net sería enviar al número de LID en el dominio de teléfonos, lo cual fallará.
            if (cleanId === lidNum) {
                console.log(`⚠️ No se puede reintentar con JID alternativo: cleanId es igual al LID (${cleanId}).`);
                return;
            }

            const altJid = cleanId + '@s.whatsapp.net';
            console.log(`🔄 Reintentando envío a JID alternativo: ${altJid} (original: ${chatId})`);
            const result = await this.sock.sendMessage(altJid, { text });
            if (result) {
                // Guardar el mapeo para futuros mensajes
                this.lidToJidMap.set(chatId, altJid);
                this.lidToJidMap.set(lidNum, altJid);
                this._saveLidMap();
                console.log(`✅ Retry exitoso! Mapeo guardado: ${chatId} -> ${altJid}`);
            }
        } catch (error) {
            console.error(`❌ Retry también falló:`, error.message);
        }
    }

    async _handleMessages(m) {
        for (const msg of m.messages || []) {
            await this._handleMessage(msg, m.type);
        }
    }

    _queueUnreadHistoryMessages(chats, messages, isLatest) {
        for (const chat of chats) {
            if (chat.id && !this.historyUnreadRemaining.has(chat.id)) {
                this.historyUnreadRemaining.set(chat.id, Number(chat.unreadCount) || 0);
            }
        }

        const lastOutgoingByChat = new Map();
        for (const message of messages) {
            const chatId = message.key?.remoteJid;
            if (!chatId || !message.key?.fromMe) continue;
            const timestamp = Number(message.messageTimestamp) || 0;
            if (timestamp > (lastOutgoingByChat.get(chatId) || 0)) {
                lastOutgoingByChat.set(chatId, timestamp);
            }
        }

        // Baileys entrega lotes de historial en orden cronológico inverso.
        // unreadCount limita la cola a mensajes no leídos, evitando contestar
        // conversaciones antiguas ya vistas.
        for (const message of messages) {
            const chatId = message.key?.remoteJid;
            if (!chatId || message.key?.fromMe || chatId.includes('@g.us') || chatId === 'status@broadcast') continue;

            const unread = this.historyUnreadRemaining.get(chatId) || 0;
            if (unread <= 0) continue;
            this.historyUnreadRemaining.set(chatId, unread - 1);

            const timestamp = Number(message.messageTimestamp) || 0;
            if (!timestamp || timestamp >= this.botStartTime || timestamp <= (lastOutgoingByChat.get(chatId) || 0)) continue;

            const body = message.message?.conversation || message.message?.extendedTextMessage?.text;
            if (!body) continue;

            const cleanId = this._getCleanId(chatId);
            const mutedUntil = this.mutedUsers.get(cleanId);
            if (mutedUntil && Date.now() < Number(mutedUntil)) continue;

            const messageId = message.key?.id || `${chatId}:${timestamp}:${body}`;
            if (this.pendingMessageQueue.add({
                id: `${chatId}:${messageId}`,
                chatId,
                cleanId,
                text: body,
                timestamp
            })) {
                console.log(`📥 Mensaje no leído del historial guardado para responder luego (${cleanId}).`);
            }
        }

        if (isLatest) this.historyUnreadRemaining.clear();
    }

    _normalizePrivateJid(jid) {
        if (typeof jid !== 'string') return null;
        const match = /^(\d+)(?:_\d+)?(?::\d+)?@(lid|s\.whatsapp\.net|c\.us)$/.exec(jid);
        if (!match) return null;
        return `${match[1]}@${match[2] === 'c.us' ? 's.whatsapp.net' : match[2]}`;
    }

    _historyChatKey(chatId) {
        const jid = this._normalizePrivateJid(chatId);
        if (!jid?.endsWith('@lid')) return jid || chatId;

        const number = jid.split('@')[0];
        const phone = this._normalizePrivateJid(this.lidToJidMap.get(jid) || this.lidToJidMap.get(number));
        return phone?.endsWith('@s.whatsapp.net') ? phone : jid;
    }

    _latestHistoryMessages(messages) {
        const unique = new Map(messages.map(item => [item.id, item]));
        return [...unique.values()].sort((a, b) => b.timestamp - a.timestamp).slice(0, HISTORY_MESSAGE_LIMIT);
    }

    _captureHistoryUnreadCounts(chats) {
        let unreadChats = 0;
        for (const chat of chats) {
            if (!chat.id || chat.unreadCount === undefined) continue;
            const count = Number.isSafeInteger(chat.unreadCount) ? Math.max(0, chat.unreadCount) : 0;
            const latest = Number(chat.lastMessageRecvTimestamp) || 0;
            const previous = this.historyUnreadCounts.get(chat.id);
            this.historyUnreadCounts.set(chat.id, {
                count: Math.min(previous?.count ?? count, count),
                latest: Math.max(previous?.latest || 0, latest)
            });
            if (count > 0) unreadChats++;
        }
        return unreadChats;
    }

    _collectRecoveryHistory(messages) {
        const stats = { oldest: null, newest: null, privateMessages: 0, inboundText: 0 };
        for (const message of messages) {
            const timestamp = Number(message?.messageTimestamp);
            if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > 253402300799) continue;
            stats.oldest = Math.min(stats.oldest ?? timestamp, timestamp);
            stats.newest = Math.max(stats.newest ?? timestamp, timestamp);

            const chatId = this._normalizePrivateJid(message.key?.remoteJid);
            if (timestamp < this.historyRecoverySince || !chatId) continue;
            if (timestamp < this.botStartTime) stats.privateMessages++;

            const outgoing = message.key.fromMe;
            const content = this.normalizeHistoryMessage?.(message.message) ?? message.message;
            if (!content || content.protocolMessage || content.reactionMessage || content.pollUpdateMessage) continue;
            if (!outgoing && message.messageStubType) continue;
            const body = content.conversation || content.extendedTextMessage?.text;

            const state = this.historyRecoveryByChat.get(chatId) || { latestOutgoing: 0, incoming: [] };
            if (outgoing) {
                state.latestOutgoing = Math.max(state.latestOutgoing, timestamp);
            } else {
                const text = typeof body === 'string' && body.trim() ? body.slice(0, 1000) : '';
                if (text && timestamp < this.botStartTime) stats.inboundText++;
                // Attachments occupy an unread slot even when there is no text to reply to.
                state.incoming = this._latestHistoryMessages([...state.incoming, {
                    id: message.key.id || `${timestamp}:${text}`,
                    text,
                    timestamp
                }]);
            }
            this.historyRecoveryByChat.set(chatId, state);
        }
        return stats;
    }

    _scheduleRecoveryHistoryFinish() {
        if (!this.historyRecoveryTargetReceived || this.historyRecoveryReady || !this.isConnected) return;
        clearTimeout(this.historyRecoveryTimer);
        this.historyRecoveryTimer = setTimeout(() => {
            try {
                this._finishRecoveryHistory();
            } catch (error) {
                console.error(`[${this.sessionId}] No se pudo guardar la recuperación histórica:`, error.message);
            }
        }, HISTORY_SETTLE_MS);
    }

    _finishRecoveryHistory() {
        const chatKey = id => this._historyChatKey(id);
        const chats = new Map();
        for (const [chatId, state] of this.historyRecoveryByChat) {
            const key = chatKey(chatId);
            const combined = chats.get(key) || { latestOutgoing: 0, incoming: [] };
            combined.latestOutgoing = Math.max(combined.latestOutgoing, state.latestOutgoing);
            combined.incoming = this._latestHistoryMessages([...combined.incoming, ...state.incoming]);
            chats.set(key, combined);
        }

        const recovered = [];
        const latestOutgoing = new Map();
        const unreadCounts = new Map();
        for (const [chatId, snapshot] of this.historyUnreadCounts) {
            const key = chatKey(chatId);
            const other = unreadCounts.get(key);
            unreadCounts.set(key, {
                count: Math.min(other?.count ?? snapshot.count, snapshot.count),
                latest: Math.max(other?.latest || 0, snapshot.latest)
            });
        }
        for (const chatId of this.historyReadChats) unreadCounts.set(chatKey(chatId), { count: 0, latest: 0 });

        let directLidChats = 0;
        let answeredChats = 0;
        let mutedChats = 0;
        let noUnreadCount = 0;
        let noRecoverableText = 0;
        let incompleteChats = 0;
        for (const [chatId, state] of chats) {
            latestOutgoing.set(chatId, state.latestOutgoing);
            if (!state.incoming.length) continue;
            const unread = unreadCounts.get(chatId);
            if (!unread?.count) {
                noUnreadCount++;
                continue;
            }
            if (unread.latest > state.incoming[0].timestamp) {
                incompleteChats++;
                continue;
            }

            const unreadText = state.incoming.slice(0, unread.count)
                .filter(item => item.text && item.timestamp < this.botStartTime);
            if (!unreadText.length) {
                noRecoverableText++;
                continue;
            }

            const unanswered = unreadText.filter(item => item.timestamp > state.latestOutgoing);
            if (!unanswered.length) {
                answeredChats++;
                continue;
            }
            const cleanId = this._getCleanId(chatId);
            if (Date.now() < Number(this.mutedUsers.get(cleanId))) {
                mutedChats++;
                continue;
            }
            if (chatId.endsWith('@lid')) directLidChats++;

            const [latest, ...older] = unanswered;
            let text = latest.text;
            for (const item of older) {
                if (item.text.length + 1 + text.length > 1000) break;
                text = `${item.text}\n${text}`;
            }
            recovered.push({
                id: `${chatId}:${latest.id}`,
                chatId,
                cleanId,
                text,
                timestamp: latest.timestamp,
                unreadRecovery: true
            });
        }

        this.pendingMessageQueue.mergeHistory(recovered, latestOutgoing, chatKey);
        this.historyRecoveryReady = true;
        this.historyRecoveryByChat.clear();
        this.historyUnreadCounts.clear();
        this.historyReadChats.clear();
        console.log(`📥 Recuperación histórica completada para ${this.sessionId} (${this.historyRecoveryMode}): ${recovered.length} chat(s) pendientes desde ${process.env.PENDING_HISTORY_SINCE}. Chats con destino LID directo: ${directLidChats}.`);
        console.log(`[${this.sessionId}] Filtros del historial: ${noUnreadCount} sin no leídos confirmados, ${incompleteChats} sin los mensajes más recientes del chat, ${noRecoverableText} sin texto no leído en el intervalo, ${answeredChats} con salida posterior, ${mutedChats} silenciado(s).`);
    }

    async _handleMessage(msg, upsertType) {
        if (!msg.message) return;

        const chatId = msg.key?.remoteJid;
        if (!chatId || chatId.includes('@g.us')) return;

        if (this._normalizePrivateJid(chatId)) {
            const altJid = msg.key.remoteJidAlt || msg.key.participantAlt;
            if (!msg.key.fromMe || altJid) {
                this._updateLidMapFromContacts([{
                    id: chatId,
                    jid: altJid,
                    pnJid: msg.key.fromMe ? undefined : msg.key.senderPn,
                    lid: msg.key.fromMe ? undefined : msg.key.senderLid
                }]);
            }
        }

        const timestamp = Number(msg.messageTimestamp) || 0;
        const beforeStart = timestamp > 0 && timestamp < this.botStartTime;
        if (this.historyRecoverySince !== null) {
            if (msg.key.fromMe && !msg.message.protocolMessage && !msg.message.reactionMessage) {
                if (!this.historyRecoveryReady) this._collectRecoveryHistory([msg]);
                if (timestamp > 0) this.pendingMessageQueue.removeBeforeTimestamp(chatId, timestamp, id => this._historyChatKey(id));
            }
            if (!this.historyRecoveryReady && !msg.key.fromMe && (upsertType === 'notify' || upsertType === 'append')) {
                this._collectRecoveryHistory([msg]);
                if (beforeStart) this._scheduleRecoveryHistoryFinish();
            }
            if (beforeStart) return;
        }

        const body = msg.message.conversation || msg.message.extendedTextMessage?.text;
        if (!body) return;

        const cleanId = this._getCleanId(chatId);
        const now = Date.now();

        if (msg.key.fromMe) {
            // Ignorar si es un mensaje enviado automáticamente por el propio bot
            const isBotMessage = body.includes('🤖') || body.includes('⏳') || body.includes('❌');
            if (isBotMessage) {
                return;
            }

            const manualReplyTimestamp = Number(msg.messageTimestamp) || 0;
            if (manualReplyTimestamp > 0) {
                const cleared = this.pendingMessageQueue.removeBeforeTimestamp(chatId, manualReplyTimestamp, id => this._historyChatKey(id));
                if (cleared > 0) {
                    console.log(`🧹 ${cleared} mensaje(s) pendiente(s) retirado(s): ya hubo respuesta manual en ${cleanId}.`);
                }
            }

            // Si TÚ respondes algo manual, activamos o desactivamos el mando humano
            if (body.toLowerCase().includes('#epg')) {
                this.mutedUsers.delete(cleanId);
                this.messageStack.cancel(chatId); // No dejar nada pendiente del bot
                // Intento extra por si hay variaciones del ID
                if (chatId.includes('@lid')) {
                    // Limpiar el original tmb
                    this.mutedUsers.delete(chatId.split('@')[0]);
                }

                console.log(`🤖 Bot reactivado EXPLÍCITAMENTE para: ${cleanId} (Manual)`);
                await this.sock.sendMessage(chatId, { text: "🤖 *Asistente Virtual reactivado.*" }, { quoted: msg });
            } else {
                // Silenciamos por 5 minutos cada vez que tú escribas algo manual
                const expiresAt = now + (5 * 60 * 1000);
                this.mutedUsers.set(cleanId, expiresAt);
                this.messageStack.cancel(chatId); // Si yo estoy contestando, el bot se calla lo que tuviera en espera
                console.log(`🔇 Mando humano activado para: ${cleanId}. Bot silenciado hasta ${new Date(expiresAt).toLocaleString()}`);
            }
            this._saveMutedUsers();
            return;
        }

        console.log(`📩 Mensaje de ${cleanId}: "${body}"`);

        // Interceptar comandos administrativos (ej. Reporte Top Programas)
        const normalizedBody = body.toLowerCase().trim();
        const isAdminCommand = normalizedBody === '/reportetop' || 
                             normalizedBody === 'reporte top' || 
                             normalizedBody === 'reporte top programas' ||
                             normalizedBody === 'reporte de programas top';

        console.log(`🔍 [DEBUG _handleMessages] normalizedBody: "${normalizedBody}", isAdminCommand: ${isAdminCommand}`);

        if (isAdminCommand) {
            if (this._isAdmin(cleanId)) {
                console.log(`👑 Comando admin de ${cleanId} detectado: "${normalizedBody}"`);
                await this.sock.sendPresenceUpdate('composing', chatId);
                await this.sock.sendMessage(chatId, { text: "⏳ *Generando el reporte de programas top en PDF...*" }, { quoted: msg });
                
                try {
                    const pdfBuffer = await this.apiService.getTopProgramasPdf();
                    if (pdfBuffer) {
                        const dateStr = new Date().toLocaleDateString('es-PE', { year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/\//g, '-');
                        await this.sock.sendMessage(chatId, {
                            document: pdfBuffer,
                            mimetype: 'application/pdf',
                            fileName: `reporte_top_programas_${dateStr}.pdf`,
                            caption: "🤖 *Aquí tienes el reporte top de programas solicitado.*"
                        }, { quoted: msg });
                    } else {
                        await this.sock.sendMessage(chatId, { text: "❌ *Error al obtener el reporte desde el servidor.*" }, { quoted: msg });
                    }
                } catch (error) {
                    console.error("❌ Error al enviar PDF del reporte:", error);
                    await this.sock.sendMessage(chatId, { text: "❌ *Hubo un error al generar o enviar el archivo PDF.*" }, { quoted: msg });
                }
            } else {
                console.log(`⚠️ Usuario no autorizado ${cleanId} intentó ejecutar comando: "${normalizedBody}"`);
            }
            return; // Terminar procesamiento, no pasarlo a la IA ni encolarlo
        }

        // Guardar mensajes recibidos durante la desconexión para responderlos
        // bajo demanda, usando la sesión de WhatsApp que ya está conectada.
        if (beforeStart) {
            // `append` puede contener historial antiguo ya visto; solo encolar
            // notificaciones nuevas entregadas mientras el bot estaba apagado.
            if (upsertType !== 'notify') return;

            const mutedUntil = this.mutedUsers.get(cleanId);
            if (mutedUntil && now < Number(mutedUntil)) {
                console.log(`⏭️ Mensaje histórico de ${cleanId} omitido: atención humana activa.`);
                return;
            }

            const messageId = msg.key?.id || `${chatId}:${timestamp}:${body}`;
            const wasAdded = this.pendingMessageQueue.add({
                id: `${chatId}:${messageId}`,
                chatId,
                cleanId,
                text: body,
                timestamp
            });
            if (wasAdded) {
                console.log(`📥 Mensaje anterior al arranque guardado para responder luego (${cleanId}).`);
            }
            return;
        }

        // 2. Verificar si el usuario está silenciado
        if (this.mutedUsers.has(cleanId)) {
            const expiry = this.mutedUsers.get(cleanId);
            if (now < expiry) {
                console.log(`⏳ Bot en espera (5 min de cortesía al humano) para ${cleanId}`);
                await this.messageStack.add(chatId, body, async (fullContent) => {
                    await this._processAndReply(msg, chatId, cleanId, fullContent);
                }, 5 * 60 * 1000); // 5 minutos de espera si el humano está activo (Mando Humano)
                return;
            } else {
                this.mutedUsers.delete(cleanId);
                this._saveMutedUsers();
                console.log(`⏳ Silencio expirado para ${cleanId}. Reactivando.`);
            }
        }

        // Feedback visual: escribiendo
        await this.sock.sendPresenceUpdate('composing', chatId);

        await this.messageStack.add(chatId, body, async (fullContent) => {
            await this._processAndReply(msg, chatId, cleanId, fullContent);
        });
    }

    _tracePendingRequest(requestId, stage) {
        if (!requestId) return;
        let virtualMemory = '';
        try {
            const status = fs.readFileSync('/proc/self/status', 'utf8');
            const peak = /^VmPeak:\s+(\d+) kB/m.exec(status)?.[1];
            if (peak) virtualMemory = `, pico virtual=${peak} KiB`;
        } catch {
            // /proc is only available on some platforms.
        }
        const rss = Math.round(process.memoryUsage.rss() / (1024 * 1024));
        console.log(`[replay-pending ${requestId.slice(0, 8)} ${this.sessionId}] ${stage} (PID=${process.pid}, RAM=${rss} MiB${virtualMemory}).`);
    }

    async replayPendingMessages({ dryRun = false, limit, connectionDeadline, requestId } = {}) {
        const listPending = () => this.pendingMessageQueue.list().filter(item => this.historyRecoveryMode === null || item.unreadRecovery === true);
        const pending = listPending();
        const result = { sessionId: this.sessionId, pending: pending.length, sent: 0, skipped: 0, failed: 0 };
        if (this.historyRecoverySince !== null && !this.historyRecoveryReady) {
            const reason = this.historyRecoveryTargetReceived
                ? 'Esperando el cierre de los últimos lotes.'
                : `Falta el lote ${this.historyRecoveryMode === 'recent' ? 'RECENT' : 'FULL'} al 100 %.`;
            return { ...result, error: `Sincronización histórica en espera. ${reason}` };
        }

        const canSend = item => {
            if (!item.unreadRecovery) return true;
            const destination = this._normalizePrivateJid(item.chatId);
            if (!destination) return false;
            if (!destination.endsWith('@lid')) return true;
            // Baileys replaces creds.me after login; sock.user can keep the pre-login object.
            const ownLid = this.sock?.authState?.creds?.me?.lid;
            // The v6 sender takes the numeric portion before ':' when constructing its device JIDs.
            return typeof ownLid === 'string' && /^\d+(?::\d+(?:@lid)?)?$/.test(ownLid);
        };
        const routable = pending.filter(canSend);
        if (routable.length < pending.length) {
            result.error = `${pending.length - routable.length} pendiente(s) conservado(s): la sesión no tiene una ruta de envío LID disponible.`;
        }
        const eligible = routable.filter(item => !(Date.now() < Number(this.mutedUsers.get(item.cleanId))));
        const selected = Number.isSafeInteger(limit) && limit > 0 ? eligible.slice(0, limit) : eligible;
        if (dryRun) return { ...result, selected: selected.length };

        if (!this.isConnected || !this.sock) {
            return { sessionId: this.sessionId, pending: pending.length, sent: 0, skipped: 0, failed: pending.length, error: 'Sesión de WhatsApp desconectada.' };
        }

        if (this.isReplayingPending) {
            return { sessionId: this.sessionId, pending: pending.length, sent: 0, skipped: 0, failed: pending.length, error: 'Ya hay una recuperación en curso.' };
        }

        this.isReplayingPending = true;
        result.skipped = pending.length - eligible.length;
        const connected = () => this.isConnected && Boolean(this.sock);
        const waitForConnection = async () => {
            while (!connected() && Date.now() < connectionDeadline) {
                const remaining = Math.max(0, connectionDeadline - Date.now());
                await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));
            }
            return connected();
        };

        try {
            for (const item of selected) {
                if (!connected() && !(await waitForConnection())) {
                    result.error = 'La sesión se desconectó antes de enviar. Los pendientes siguen en cola.';
                    break;
                }
                const mutedUntil = this.mutedUsers.get(item.cleanId);
                if (!canSend(item) || Date.now() < Number(mutedUntil) || !this.pendingMessageQueue.list().some(message => message.id === item.id)) {
                    result.skipped++;
                    continue;
                }

                let attemptedSend = false;
                try {
                    const destination = item.unreadRecovery
                        ? this._normalizePrivateJid(item.chatId)
                        : this._resolveJidForSending(item.chatId);
                    const apiIdentifier = item.unreadRecovery && destination.endsWith('@lid')
                        ? `lid:${destination.split('@')[0]}`
                        : item.cleanId;
                    this._tracePendingRequest(requestId, 'Solicitando respuesta a la API');
                    const replyData = await this.apiService.sendMessage(item.text, apiIdentifier);
                    this._tracePendingRequest(requestId, 'Terminó la consulta a la API');
                    if (!replyData) {
                        result.failed++;
                        console.error(`❌ No se pudo generar respuesta para pendiente ${item.id}; se conserva en cola.`);
                        continue;
                    }

                    if (!connected() && !(await waitForConnection())) {
                        result.error = 'La sesión se desconectó antes de enviar. Los pendientes siguen en cola.';
                        break;
                    }
                    if (!canSend(item) || Date.now() < Number(this.mutedUsers.get(item.cleanId)) ||
                        !this.pendingMessageQueue.list().some(message => message.id === item.id)) {
                        result.skipped++;
                        continue;
                    }
                    const reply = replyData.reply?.trim();
                    if (!reply) {
                        this.pendingMessageQueue.remove(item.id);
                        result.skipped++;
                        console.log(`😶 Pendiente ${item.id} omitido: la API devolvió respuesta vacía.`);
                        continue;
                    }

                    const formattedReply = reply.replace(/\*\*/g, '*');
                    attemptedSend = true;
                    this._tracePendingRequest(requestId, 'Iniciando el envío a WhatsApp');
                    const sentMessage = await this.sock.sendMessage(destination, { text: formattedReply });
                    this._tracePendingRequest(requestId, 'Baileys devolvió el resultado del intento');
                    if (item.unreadRecovery && !sentMessage?.key?.id) {
                        throw new Error('Baileys no devolvió el identificador del mensaje enviado.');
                    }
                    this.pendingMessageQueue.remove(item.id);
                    result.sent++;

                    if (replyData.handover) {
                        this.mutedUsers.set(item.cleanId, Date.now() + (24 * 60 * 60 * 1000));
                        this._saveMutedUsers();
                    }

                    console.log(`✅ Respuesta pendiente enviada a ${item.cleanId}.`);
                    await new Promise(resolve => setTimeout(resolve, 1000));
                } catch (error) {
                    result.failed++;
                    console.error(`❌ No se pudo responder el pendiente ${item.id}; se conserva en cola:`, error.message);
                    if (attemptedSend && connectionDeadline !== undefined) {
                        result.error = 'El resultado del intento de envío es incierto. Revisa WhatsApp antes de volver a ejecutarlo.';
                        break;
                    }
                }
            }
        } finally {
            this.isReplayingPending = false;
        }

        result.remaining = listPending().length;
        return result;
    }

    async _processAndReply(originalMsg, chatId, cleanId, content) {
        try {
            // Resolver LID a JID real antes de enviar
            const sendToJid = this._resolveJidForSending(chatId);

            await this.sock.sendPresenceUpdate('composing', sendToJid).catch(() => {});

            const replyData = await this.apiService.sendMessage(content, cleanId);
            const reply = replyData?.reply;
            const handover = replyData?.handover;

            if (reply && reply.trim().length > 0) {
                console.log(`🤖 Respondiendo a ${cleanId} (JID: ${sendToJid}): "${reply.substring(0, 50)}..."`);
                const formattedReply = reply.replace(/\*\*/g, '*');

                // Enviar el mensaje
                const sentMsg = await this.sock.sendMessage(sendToJid, { text: formattedReply }, { quoted: originalMsg });

                // Intentar capturar el JID real alternativo desde la respuesta si enviamos a un LID
                if (chatId.includes('@lid')) {
                    const sentAltJid = sentMsg?.key?.remoteJidAlt || sentMsg?.key?.participantAlt;
                    if (sentAltJid && sentAltJid.includes('@s.whatsapp.net')) {
                        this.lidToJidMap.set(chatId, sentAltJid);
                        const lidNum = chatId.split('@')[0].split(':')[0];
                        this.lidToJidMap.set(lidNum, sentAltJid);
                        this._saveLidMap();
                        console.log(`📇 Mapeo capturado al enviar mensaje: ${chatId} -> ${sentAltJid}`);
                    }

                    // Registrar para retry automático vía ACK
                    if (sentMsg?.key?.id) {
                        this.pendingReplies.set(sentMsg.key.id, {
                            chatId,
                            cleanId,
                            text: formattedReply
                        });
                        // Limpiar después de 30 segundos si no hubo ACK
                        setTimeout(() => this.pendingReplies.delete(sentMsg.key.id), 30000);
                    }
                }

                // Si la IA activó el handover, silenciamos al bot para este usuario
                if (handover) {
                    const now = Date.now();
                    const expiresAt = now + (24 * 60 * 60 * 1000);
                    this.mutedUsers.set(cleanId, expiresAt);
                    this._saveMutedUsers();
                    console.log(`🔇 Mando humano activado via IA para: ${cleanId}. Bot silenciado por 24h.`);
                }
            } else {
                console.log(`😶 Backend devolvió respuesta VACÍA para ${cleanId}`);
            }

            await this.sock.sendPresenceUpdate('paused', sendToJid).catch(() => {});
        } catch (error) {
            console.error(`❌ Error in processAndReply para ${cleanId}:`, error.message);
            // Si el envío falló con excepción y era LID, intentar con @s.whatsapp.net
            if (chatId.includes('@lid')) {
                try {
                    const fallbackJid = cleanId + '@s.whatsapp.net';
                    console.log(`🔄 Fallback: intentando enviar a ${fallbackJid}`);
                    const replyData = await this.apiService.sendMessage(content, cleanId);
                    if (replyData?.reply) {
                        const formattedReply = replyData.reply.replace(/\*\*/g, '*');
                        await this.sock.sendMessage(fallbackJid, { text: formattedReply });
                    }
                } catch (retryErr) {
                    console.error(`❌ Fallback también falló:`, retryErr.message);
                }
            }
            await this.sock.sendPresenceUpdate('paused', chatId).catch(() => {});
        }
    }
}

module.exports = BotInstance;
