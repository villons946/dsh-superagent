// Run from the source root via npm run release. Never publish or create a Git repo.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const root = process.cwd()
const pkg = 'packages/bundle'
const read = file => fs.readFileSync(file, 'utf8')
const meta = JSON.parse(read(pkg+'/package.json'))
const lock = JSON.parse(read('package-lock.json'))
assert.equal(lock.version,meta.version)
assert.equal(meta.name,'superdsh-bundle')
assert.match(meta.version,/^\d+\.\d+\.\d+(?:-rc\.\d+)?$/)
const out = path.resolve('dist')
const source = 'dsh-superagent-'+meta.version+'-source.zip'
const entries = read('release-files.txt').trim().split(/\r?\n/)
const regular = file => {
  assert.match(file,/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/)
  let current = root
  for(const segment of file.split('/')){
    assert.ok(!['.','..','.git','node_modules','dist'].includes(segment.toLowerCase()))
    current = path.join(current,segment)
    assert.ok(!fs.lstatSync(current).isSymbolicLink(), 'Refuse link: '+file)
  }
  assert.ok(fs.statSync(current).isFile())
}
assert.equal(new Set(entries.map(f=>f.toLowerCase())).size,entries.length)
for(const f of entries) regular(f)
const files = ['package.json','cordis.patch.yml','lib/index.js','THIRD_PARTY_NOTICES.md','LICENSE','NOTICE']
for(const f of files) regular(pkg+'/'+f)
const project = JSON.parse(read('package.json'))
for (const manifest of [project,meta,lock.packages['']]) assert.equal(manifest.license,'Apache-2.0')
assert.equal(project.author,meta.author)
assert.ok(project.author && project.private && meta.private)
for (const file of ['LICENSE','NOTICE']) {
  assert.ok(entries.includes(file) && entries.includes(pkg+'/'+file))
  assert.equal(read(file),read(pkg+'/'+file))
}
const licenseHash = createHash('sha256').update(read('LICENSE').replaceAll('\r\n','\n')).digest('hex')
assert.equal(licenseHash,'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30','Expected the Apache License 2.0 text')
assert.ok(read('NOTICE').split(/\r?\n/).includes('Copyright 2026 '+project.author))
for(const name of ['cosmokit','schemastery']){
  const base = 'node_modules/@deepseek-ai/'+name
  const license = read(base+'/LICENSE').replaceAll('\r\n','\n').trim()
  const notice = read(pkg+'/THIRD_PARTY_NOTICES.md').replaceAll('\r\n','\n')
  assert.ok(notice.includes(license) && notice.includes('@deepseek-ai/'+name+'@'+lock.packages[base].version))
}
if (fs.existsSync(out)) assert.ok(fs.lstatSync(out).isDirectory() && !fs.lstatSync(out).isSymbolicLink())
else fs.mkdirSync(out)
const opts = {encoding:'utf8',windowsHide:true}
const [info] = JSON.parse(execFileSync(process.execPath,[process.env.npm_execpath,'pack','--ignore-scripts','--json','--pack-destination',out],{...opts,cwd:pkg}))
assert.deepEqual(info.files.map(f=>f.path).sort(),files.sort())
assert.equal(info.filename,meta.name+'-'+meta.version+'.tgz')
const list = f => execFileSync('tar',['-tf',path.join(out,f)],opts).trim().replaceAll('\\','/').split(/\r?\n/).sort()
assert.deepEqual(list(info.filename),files.map(f=>'package/'+f).sort())
execFileSync('tar',['-a','-cf',path.join(out,source),...entries],opts)
assert.deepEqual(list(source),[...entries].sort())
const sums = [source,info.filename].map(f=>createHash('sha256').update(fs.readFileSync(path.join(out,f))).digest('hex')+'  '+f)
fs.writeFileSync(path.join(out,'SHA256SUMS.txt'),sums.join('\n')+'\n')
console.log(sums.join('\n'))
