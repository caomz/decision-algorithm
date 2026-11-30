'use strict';
const {test,after}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
const {inspect,field}=require('../scripts/dedupe.js');
const root=fs.mkdtempSync(path.join(process.env.TEST_ARTIFACT_ROOT||os.tmpdir(),'dedupe-regression-'));
after(()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{}});
const notes=path.join(root,'笔记 空格');fs.mkdirSync(notes);
const entry=(id,transcript='')=>'---\nnote_id: "'+id+'"\n'+(transcript?'transcript: "'+transcript+'"\n':'')+'---\n正文\n';
fs.writeFileSync(path.join(notes,'a.md'),entry('n1','a_原文.md'));
fs.writeFileSync(path.join(notes,'b.md'),entry('n1','../outside.md')+'longer is not necessarily better');
fs.writeFileSync(path.join(notes,'a_原文.md'),entry('n1')+'original');
fs.writeFileSync(path.join(root,'outside.md'),'private fixture');
// A file symbolic link needs extra privilege on some Windows hosts (EPERM).
// The link case then uses a directory junction instead: lstat reports it as a
// symbolic link too, and it needs no privilege. If neither can be created the
// link assertion skips, and a skip never counts as a pass for that behaviour.
// (node:test treats any skip value other than false as a skip, even null.)
let linkKind='symlink',linkSkip=false;
try{fs.symlinkSync(path.join(root,'outside.md'),path.join(notes,'link.md'));}
catch(error){
  if(process.platform!=='win32'||!['EPERM','EACCES'].includes(error.code))throw error;
  // A third n1 note sits behind the junction: read or traversed, it would
  // change the inventory, so the skip is what keeps the inventory at two.
  const outsideDir=path.join(root,'outside-dir');fs.mkdirSync(outsideDir);fs.writeFileSync(path.join(outsideDir,'c.md'),entry('n1'));
  try{fs.symlinkSync(outsideDir,path.join(notes,'link'),'junction');linkKind='junction';}
  catch(second){linkSkip='symbolic links and junctions cannot be created on this host: '+second.code;}
}
console.log('# dedupe link fixture: '+(linkSkip||linkKind));
const snapshot=()=>fs.readdirSync(notes).filter(n=>!fs.lstatSync(path.join(notes,n)).isSymbolicLink()).map(n=>[n,crypto.createHash('sha256').update(fs.readFileSync(path.join(notes,n))).digest('hex')]);
const before=snapshot();
const script=path.resolve(__dirname,'../scripts/dedupe.js');
const run=(args,env={})=>spawnSync(process.execPath,[script,...args],{env:{PATH:process.env.PATH,GET_BIJI_HOME:path.join(root,'state-must-not-exist'),...env},encoding:'utf8'});
test('only frontmatter provides note identity',()=>{assert.equal(field('body\nnote_id: hidden','note_id'),null);assert.equal(field(entry('n1'),'note_id'),'n1');});
test('read-only inventory retains all versions without ranking by size',()=>{const result=inspect(notes);assert.equal(result.duplicates.length,1);assert.equal(result.duplicates[0].files.length,2);assert.equal(result.duplicates[0].decision,'manual_review_required');assert.equal(result.files_deleted,0);assert.deepEqual(snapshot(),before);});
test('paired paths cannot escape root',()=>{const result=inspect(notes);assert.equal(result.duplicates[0].files.find(x=>x.file.endsWith('b.md')).transcript.status,'outside_notes_root');});
test('link entries in the notes directory are skipped and never read',{skip:linkSkip},()=>{const result=inspect(notes);assert.equal(result.skipped[0].reason,'symlink');assert.ok(path.basename(result.skipped[0].file).startsWith('link'),linkKind+': '+result.skipped[0].file);assert.equal(result.duplicates[0].files.length,2,'nothing behind the link joins the inventory');});
test('no implicit private configuration or directory creation',()=>{assert.notEqual(run([]).status,0);assert.equal(fs.existsSync(path.join(root,'state-must-not-exist')),false);});
test('CLI plan is idempotent and legacy delete/apply switches fail closed',()=>{const args=['--notes-dir',notes,'--json'];const a=run(args);const b=run(args);assert.equal(a.status,0);assert.equal(a.stdout,b.stdout);for(const flag of ['--apply','--delete','--force'])assert.notEqual(run([...args,flag]).status,0);assert.deepEqual(snapshot(),before);});
test('plan output is exclusive and existing plan is preserved',()=>{const out=path.join(root,'plan.json');const args=['--notes-dir',notes,'--output',out];assert.equal(run(args).status,0);const bytes=fs.readFileSync(out);assert.notEqual(run(args).status,0);assert.deepEqual(fs.readFileSync(out),bytes);assert.deepEqual(snapshot(),before);});
