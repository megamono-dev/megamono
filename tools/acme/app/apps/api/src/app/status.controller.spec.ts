import { StatusController } from './status.controller';

describe('StatusController', () => {
  it('says the API is up', () => {
    expect(new StatusController().status()).toEqual({
      service: 'api',
      status: 'ok',
    });
  });
});
