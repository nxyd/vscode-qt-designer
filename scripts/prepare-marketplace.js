const fs = require('node:fs');

const { GITHUB_REF_TYPE, GITHUB_REF_NAME, GITHUB_REPOSITORY } = process.env;
const manifestPath = 'package.json';
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

if (!manifest.publisher || manifest.publisher === 'local' || !/^[a-z0-9][a-z0-9-]*$/i.test(manifest.publisher)) {
    throw new Error('Set the Marketplace publisher ID in package.json.');
}
if (GITHUB_REF_TYPE !== 'tag' || GITHUB_REF_NAME !== `v${manifest.version}` || !/^\d+\.\d+\.\d+$/.test(manifest.version)) {
    throw new Error(`Publish a version tag that matches package.json exactly (v${manifest.version}).`);
}
if (!GITHUB_REPOSITORY || !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(GITHUB_REPOSITORY)) {
    throw new Error('GITHUB_REPOSITORY must identify the GitHub owner and repository.');
}

const repository = `https://github.com/${GITHUB_REPOSITORY}`;
manifest.repository = { type: 'git', url: `${repository}.git` };
manifest.homepage = repository;
manifest.bugs = { url: `${repository}/issues` };
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
