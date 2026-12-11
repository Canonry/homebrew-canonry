import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const formula = 'Formula/canonry.rb';
const registry = 'https://registry.npmjs.org';
const packageName = '@canonry/canonry';
const tarball = version => `${registry}/${packageName}/-/canonry-${version}.tgz`;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

function parseVersion(version) {
  if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version)) {
    throw new Error('INVALID_STABLE_VERSION');
  }
  return version.split('.').map(BigInt);
}

function isNewer(requested, current) {
  for (let i = 0; i < requested.length; i++) {
    if (requested[i] !== current[i]) return requested[i] > current[i];
  }
  return false;
}

function readMain() {
  git('fetch', '--quiet', '--no-tags', 'origin', 'refs/heads/main');
  const tip = git('rev-parse', 'FETCH_HEAD');
  git('switch', '--quiet', '--detach', tip);
  if (!lstatSync(formula).isFile() || git('status', '--porcelain', '--untracked-files=no')) {
    throw new Error('UNEXPECTED_CHECKOUT');
  }
  const source = readFileSync(formula, 'utf8');
  const fields = source.match(/^\s*(?:url|sha256|version)\b/gm);
  const block = source.match(/^  url "([^"\n]+)"\n  sha256 "[a-f0-9]{64}"$/m);
  if (fields?.length !== 2 || !block) throw new Error('INVALID_FORMULA');
  const version = block[1].match(/canonry-([0-9.]+)\.tgz$/)?.[1];
  if (!version || block[1] !== tarball(version)) throw new Error('INVALID_FORMULA_URL');
  return { tip, source, block: block[0], version };
}

async function download(url, timeout) {
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeout) });
    if (response.ok) return Buffer.from(await response.arrayBuffer());
  } catch {
    // A newly published version may not be available on every registry mirror yet.
  }
}

async function resolveChecksum(version) {
  const metadata = `${registry}/@canonry%2fcanonry/${version}`;
  for (let attempt = 1; attempt <= 60; attempt++) {
    const bytes = await download(metadata, 10_000);
    if (bytes) {
      const info = JSON.parse(bytes);
      if (info.name !== packageName || info.version !== version || info.dist?.tarball !== tarball(version)) {
        throw new Error('UNEXPECTED_NPM_RELEASE');
      }
      const archive = await download(info.dist.tarball, 30_000);
      if (archive?.length) {
        const integrity = 'sha512-' + createHash('sha512').update(archive).digest('base64');
        if (info.dist.integrity !== integrity) throw new Error('INVALID_NPM_INTEGRITY');
        return createHash('sha256').update(archive).digest('hex');
      }
    }
    console.log(`${packageName}@${version} is still processing (attempt ${attempt}/60)`);
    if (attempt < 60) await sleep(10_000);
  }
  throw new Error('NPM_RELEASE_UNAVAILABLE');
}

async function bump(version) {
  const requested = parseVersion(version);
  let checksum, failedTip;
  let pushes = 0;
  while (true) {
    const main = readMain();
    if (!isNewer(requested, parseVersion(main.version))) {
      console.log(`SKIP: main is already at ${main.version}, requested ${version}`);
      return;
    }
    if (!checksum) {
      checksum = await resolveChecksum(version);
      continue; // A newer release could have landed during registry propagation.
    }
    if (failedTip === main.tip || pushes >= 5) throw new Error('PUSH_FAILED');
    const block = `  url "${tarball(version)}"\n  sha256 "${checksum}"`;
    writeFileSync(formula, main.source.replace(main.block, block));
    git('-c', 'user.name=github-actions[bot]',
        '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
        'commit', '-m', `canonry ${version}`, '--', formula);
    pushes++;
    try {
      git('push', 'origin', 'HEAD:refs/heads/main');
      console.log(`Published ${version} sha256=${checksum}`);
      return;
    } catch {
      // Rebuild on the winning tip only if this release is still newer.
      failedTip = main.tip;
    }
  }
}

await bump(process.env.VERSION);
