import { Controller, Get } from '@nestjs/common';

/** GET /api/status, which the web app and the Apple app read. */
@Controller('status')
export class StatusController {
  @Get()
  status() {
    return { service: 'api', status: 'ok' };
  }
}
