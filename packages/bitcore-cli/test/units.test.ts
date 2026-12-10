import assert from 'assert';
import { Utils } from '../src/utils';

describe('Utils units', function() {
  describe('TRX (1 TRX = 1,000,000 sun)', function() {
    it('should display sun as 6-decimal TRX', function() {
      assert.strictEqual(Utils.amountFromSats('trx', 1234567), '1.234567');
      assert.strictEqual(Utils.amountFromSats('trx', 1000000), '1');
      assert.strictEqual(Utils.amountFromSats('TRX', 1), '0.000001');
    });

    it('should convert TRX amounts to sun', function() {
      assert.strictEqual(Utils.amountToSats('trx', '1.5'), 1500000n);
      assert.strictEqual(Utils.amountToSats('trx', 0.000001), 1n);
    });

    it('should label TRX fees in sun, not gwei', function() {
      assert.strictEqual(Utils.getFeeUnit('trx'), 'sun');
      assert.strictEqual(Utils.displayFeeRate('trx', 1000), '1000 sun');
    });
  });
});
