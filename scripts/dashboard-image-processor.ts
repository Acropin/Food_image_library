import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { buildDashboardPreview, processDashboardImage } from '../src/lib/images/dashboard-preview';

const token = process.env.IMAGE_PROCESSOR_TOKEN;
if (!token || token.length < 32) throw new Error('Configure IMAGE_PROCESSOR_TOKEN with at least 32 characters.');
const application = express();
const auth = Buffer.from('Bearer ' + token);
application.post('/process', (request, response, next) => {
  const supplied = Buffer.from(request.get('Authorization') || '');
  if (supplied.length !== auth.length || !timingSafeEqual(supplied, auth)) {
    response.status(401).json({ error: 'Processor authentication required.' });
    return;
  }
  next();
}, express.raw({ type: 'application/octet-stream', limit: '20mb' }), async (request, response) => {
  if (!Buffer.isBuffer(request.body) || !request.body.length) {
    response.status(400).json({ error: 'Image data is required.' });
    return;
  }
  try {
    const pack = ({ bytes, ...metadata }: Awaited<ReturnType<typeof buildDashboardPreview>>) =>
      ({ ...metadata, base64: bytes.toString('base64') });
    if (request.query.preview === '1') {
      response.json({ preview: pack(await buildDashboardPreview(request.body)), cleanExif: true });
      return;
    }
    const { master, preview, cleanExif } = await processDashboardImage(request.body);
    response.json({ master: pack(master), preview: pack(preview), cleanExif });
  } catch (error) {
    const detail = error instanceof Error && error.message.includes('KiB budget') ? error.message : 'Unable to decode or encode this image.';
    response.status(422).json({ error: detail });
  }
});
application.use((error: { status?: number }, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
  response.status(error.status === 413 ? 413 : 400).json({ error: 'Invalid image request or input exceeds 20 MiB.' });
});
application.listen(Number(process.env.PORT || 8788), process.env.BIND_HOST || '127.0.0.1');
