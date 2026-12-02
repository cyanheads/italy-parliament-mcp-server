/** @fileoverview Verify the outbound TLS protocol using Node, including when Vitest runs under Bun. */
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

it('uses HTTP/1.1 for parliamentary requests in Node', async () => {
  const executable = process.versions.bun
    ? process.env.PATH?.split(delimiter)
        .map((directory) => join(directory, process.platform === 'win32' ? 'node.exe' : 'node'))
        .find(
          (binary) => existsSync(binary) && realpathSync(binary) !== realpathSync(process.execPath),
        )
    : process.execPath;
  if (!executable) throw new Error('The Node transport check requires Node on PATH.');
  const { stdout } = await promisify(execFile)(
    executable,
    ['tests/helpers/upstream-protocol.mjs'],
    { timeout: 4000 },
  );
  expect(JSON.parse(stdout)).toEqual([['http/1.1']]);
});
