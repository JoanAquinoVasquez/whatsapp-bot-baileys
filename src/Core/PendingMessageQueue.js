const fs = require('fs');
const path = require('path');

class PendingMessageQueue {
    constructor(sessionId) {
        this.filePath = path.join(__dirname, '../../pending-messages', `${sessionId}.json`);
    }

    list() {
        try {
            if (!fs.existsSync(this.filePath)) return [];
            const messages = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
            return Array.isArray(messages) ? messages : [];
        } catch (error) {
            console.error(`No se pudo leer la cola de pendientes ${this.filePath}:`, error.message);
            return [];
        }
    }

    add(message) {
        const messages = this.list();
        if (messages.some(item => item.id === message.id)) return false;

        messages.push({ ...message, queuedAt: new Date().toISOString() });
        this._write(messages);
        return true;
    }

    mergeHistory(recovered, latestOutgoing, chatKey) {
        const recoveredByChat = new Map(recovered.map(item => [chatKey(item.chatId), item]));
        const current = this.list();
        const remaining = current.filter(item => {
            if (item.unreadRecovery === true) return false;
            const key = chatKey(item.chatId);
            const cutoff = Math.max(latestOutgoing.get(key) || 0, recoveredByChat.get(key)?.timestamp || 0);
            return !cutoff || Number(item.timestamp) > cutoff;
        });
        const queuedAt = new Date().toISOString();
        remaining.push(...recovered.map(item => ({ ...item, queuedAt })));
        if (recovered.length || remaining.length !== current.length) this._write(remaining);
    }

    removeReadHistoryChats(chatIds, chatKey) {
        const keys = new Set(chatIds.map(chatKey));
        const messages = this.list();
        const remaining = messages.filter(item => item.unreadRecovery !== true || !keys.has(chatKey(item.chatId)));
        if (remaining.length !== messages.length) this._write(remaining);
    }

    remove(id) {
        const messages = this.list();
        const remaining = messages.filter(message => message.id !== id);
        if (remaining.length !== messages.length) this._write(remaining);
    }

    removeBeforeTimestamp(chatId, timestamp, chatKey = id => id) {
        const messages = this.list();
        const key = chatKey(chatId);
        const remaining = messages.filter(message =>
            chatKey(message.chatId) !== key || Number(message.timestamp) > timestamp
        );
        const removed = messages.length - remaining.length;
        if (removed > 0) this._write(remaining);
        return removed;
    }

    _write(messages) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        const tempPath = `${this.filePath}.${process.pid}.tmp`;
        fs.writeFileSync(tempPath, JSON.stringify(messages, null, 2), { mode: 0o600 });
        fs.renameSync(tempPath, this.filePath);
    }
}

module.exports = PendingMessageQueue;
