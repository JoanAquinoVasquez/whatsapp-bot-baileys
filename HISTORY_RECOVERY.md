# Recuperar mensajes de muchos chats

El comando `replay-pending` solo responde mensajes que ya estén guardados en `pending-messages/`. Si Baileys nunca recibió esos mensajes, se necesita una sincronización del historial de WhatsApp.

## Alcance

El modo de recuperación agrupa hasta cinco mensajes de texto por chat, desde `PENDING_HISTORY_SINCE` hasta el arranque del bot. Solo prepara una respuesta por chat si el historial recibido no muestra un mensaje saliente posterior. Excluye grupos, estados, chats silenciados e identificadores sin número de teléfono resuelto.

La fecha limita lo que se guarda, pero WhatsApp/Baileys puede transferir más historial durante la sincronización. El historial completo puede consumir mucha memoria y el servidor ya presentó errores de memoria, así que conviene hacerlo solo en `session-1` y vigilar los logs y la memoria.

## Despliegue normal

Sube los archivos modificados al directorio del bot. El workflow de GitHub Actions del API no despliega ese directorio. Conserva el `.env` y `sessions/` del servidor y deja `BAILEYS_FULL_HISTORY` sin activar. Reinicia PM2 y comprueba en los logs que `session-1` vuelva a conectarse con sus credenciales actuales.

## Prueba de recuperación

La sincronización en producción todavía requiere una prueba. Hazla en una ventana en la que puedas vigilar el servidor, con acceso al teléfono para escanear el QR si hace falta. Para activar temporalmente el modo en `session-1`, agrega estas variables al `.env` del servidor.

```env
BAILEYS_SESSIONS=session-1
BAILEYS_FULL_HISTORY=true
PENDING_HISTORY_SINCE=2026-09-01
```

La solicitud de historial completo se envía durante la vinculación. Reiniciar PM2 con una sesión ya vinculada no garantiza que WhatsApp reenvíe el historial. Si necesitas una vinculación nueva para la prueba, coordina el cambio desde **Dispositivos vinculados** en WhatsApp y ten listo el teléfono antes de desvincular la sesión actual.

El envío de pendientes queda bloqueado en este modo hasta que Baileys reciba un lote `FULL` al 100 %. Busca `Recuperación histórica completada` en los logs y revisa el conteo antes de hacer una prueba. WhatsApp puede entregar menos de tres meses de historial.

```bash
npm run replay-pending -- --dry-run --limit=5
npm run replay-pending -- --limit=5
```

El primer comando muestra los conteos sin contactar a nadie. El segundo envía hasta cinco respuestas por sesión conectada. Tras el primer lote, revisa en WhatsApp que las respuestas sean pertinentes antes de continuar.

## Al terminar

Desactiva `BAILEYS_FULL_HISTORY`, elimina `PENDING_HISTORY_SINCE` y restablece el valor habitual de `BAILEYS_SESSIONS`. Reinicia PM2. La cola ya guardada persiste después del reinicio.
