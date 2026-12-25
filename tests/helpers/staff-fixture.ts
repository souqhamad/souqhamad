import assert from 'node:assert/strict';

export const activeStaffAccount = { role: 'admin', deletedAt: null, sessionVersion: 0 };

/** Model the actor row separately from the mutation's target row. */
export function staffAccountQuery(actorId: string) {
  return async (sql: TemplateStringsArray, id: string, fingerprint: string) => {
    assert.equal(sql.join('?').replace(/\s+/g, ' ').trim(),
      'SELECT role, "deletedAt", "sessionVersion" FROM "User" WHERE id = ? ' +
      'AND NOT EXISTS (SELECT 1 FROM "RevokedSession" WHERE id = ?) FOR SHARE NOWAIT');
    assert.equal(id, actorId);
    assert.match(fingerprint, /^[a-f0-9]{64}$/);
    return [{ ...activeStaffAccount }];
  };
}
