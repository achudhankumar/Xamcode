'use strict';
const {existsSync}=require('node:fs');
const {spawnSync}=require('node:child_process');
for(const variable of ['XAMCODE_PGLITE_MODULE','XAMCODE_NATIVE_PG_MODULE']){
  const configured=process.env[variable];
  if(!configured||!existsSync(configured)){
    console.error(variable+' must point to an installed test runtime. See README.md.');
    process.exit(1);
  }
}
const result=spawnSync(process.execPath,['--test','tests/staged-postgres.test.js'],{stdio:'inherit'});
process.exit(result.status??1);
