import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Android 换机数据排除规则', () => {
  it('cloud-backup 与 device-transfer 均排除全部应用数据域，确保换机仅通过加密 .skbak 进行', () => {
    const xml = readFileSync(
      resolve(__dirname, '../android/app/src/main/res/xml/data_extraction_rules.xml'),
      'utf8',
    );
    const cloudBlock = xml.match(/<cloud-backup>([\s\S]*?)<\/cloud-backup>/)?.[1] ?? '';
    const d2dBlock = xml.match(/<device-transfer>([\s\S]*?)<\/device-transfer>/)?.[1] ?? '';
    for (const domain of ['root', 'file', 'database', 'sharedpref', 'external']) {
      const rule = `<exclude domain="${domain}" path="." />`;
      expect(cloudBlock).toContain(rule);
      expect(d2dBlock).toContain(rule);
    }
  });
});
