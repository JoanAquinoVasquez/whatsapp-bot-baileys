# Recuperar mensajes pendientes de WhatsApp

Cuando Baileys entregue al reconectarse mensajes anteriores al arranque, el bot los guardará en `pending-messages/` en vez de descartarlos. La cola queda separada por sesión y persiste aunque PM2 se reinicie.

Ejecuta los comandos desde la carpeta `whatsapp-bot-baileys`, con el proceso `index` de PM2 activo:

```bash
npm run replay-pending -- --dry-run
npm run replay-pending
```

El primer comando muestra cuántos pendientes hay por sesión, sin enviar respuestas. El segundo envía respuestas mediante la sesión activa, una por mensaje. Las respuestas vacías de la API se omiten; si falla la API o el envío de WhatsApp, el mensaje permanece en la cola para volver a intentarlo. Los mensajes de usuarios silenciados por atención humana permanecen pendientes.

La cola solo puede incluir mensajes que WhatsApp entregue a Baileys durante la reconexión. No puede recuperar mensajes que Baileys no haya recibido. Si una persona ya respondió manualmente mientras el bot estaba apagado, los mensajes históricos anteriores a esa respuesta se eliminan de la cola cuando Baileys sincroniza la respuesta manual.
