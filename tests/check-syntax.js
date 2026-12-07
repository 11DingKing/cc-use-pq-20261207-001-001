import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

let checked = 0;
for (const root of ['gateway','tests']) {
  for (const file of readdirSync(root,{recursive:true}).filter(path=>path.endsWith('.js'))) {
    const result = spawnSync(process.execPath,['--check',join(root,file)],{stdio:'inherit'});
    if (result.error) throw result.error;
    if (result.status!==0) process.exit(result.status??1);
    checked++;
  }
}
console.log('JavaScript modules checked:',checked);
