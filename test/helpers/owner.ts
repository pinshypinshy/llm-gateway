// テスト用の Owner。キーを発行し、本番と同じ Owner.authenticate を通して作る。

import { addKey } from '../../src/auth/keys.ts';
import { Owner } from '../../src/auth/owner.ts';

export function testOwner(name = 'test'): Owner {
  const { records, key } = addKey([], name, { webSearch: false });
  const result = Owner.authenticate(key, records, new Date());
  if (!result.ok) throw new Error(`test owner could not be authenticated: ${result.reason}`);
  return result.owner;
}
