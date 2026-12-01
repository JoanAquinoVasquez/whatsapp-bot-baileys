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

    remove(id) {
        const messages = this.list();
        const remaining = messages.filter(message => message.id !== id);
        if (remaining.length !== messages.length) this._write(remaining);
    }

    removeBeforeTimestamp(chatId, timestamp) {
        const messages = this.list();
        const remaining = messages.filter(message =>
            message.chatId !== chatId || Number(message.timestamp) > timestamp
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
