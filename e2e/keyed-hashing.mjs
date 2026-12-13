// Scenario: the opt-in keyed-hashing switch in Advanced (girder-sivacor#180).
//
// Off by default, so a submission is plain sha256 with no key; on, the server
// makes a per-submission HMAC key, the monitor offers it as a download, and the
// exported workflow says so. Import drives the switch both ways.
//
//   node e2e/keyed-hashing.mjs
//
// Runs two real rocker/r-ver submissions, so it needs a worker.

import fs from 'fs';
import os from 'os';
import path from 'path';
import {
    API,
    apiGet,
    cancelActiveSubmissions,
    getToken,
    onAbort,
    open,
    resetToRunner,
    setKeyedHashing,
    sleep,
    submitJob,
    waitTerminal,
} from './lib.mjs';

const checks = [];
const check = (name, ok, detail) => {
    checks.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`);
};

const TAG = '4.6.2'; // lib.mjs's default, spelled out for the import files below
const token = await getToken();
// The two runs below are real submissions; one left active blocks every
// later scenario on this account.
onAbort(() => cancelActiveSubmissions(token));
const toggle = (page) => page.locator('#keyed-hashing-toggle');
const digest = (page) => page.locator('.advanced-digest').innerText();

/** The submission folder's metadata, which is what prepare_submission wrote. */
async function folderMeta(jobId) {
    const folders = await apiGet(
        `/folder?parentType=collection&parentId=${await submissionsCollection()}&limit=0`,
        token
    );
    return folders.find((f) => f.meta?.job_id === jobId)?.meta ?? {};
}

async function submissionsCollection() {
    const res = await fetch(`${API}/collection?text=Submissions`, {
        headers: { 'Girder-Token': token },
    }).then((r) => r.json());
    return res.find((c) => c.name === 'Submissions')._id;
}

async function exportedYaml(page) {
    const card = page.locator('.file-card', { hasText: 'Workflow definition' });
    const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 30000 }),
        card.locator('button.download-button').click(),
    ]);
    const out = path.join(os.tmpdir(), 'sivacor-e2e-keyed-export.yaml');
    await dl.saveAs(out);
    return fs.readFileSync(out, 'utf8');
}

const { page, close } = await open();
await resetToRunner(page);
await sleep(1000);

// -- the control ----------------------------------------------------------
check('the switch is inside Advanced', (await page.locator('details.advanced-section #keyed-hashing-toggle').count()) === 1);
check('off by default', !(await toggle(page).isChecked()));
check('the digest does not mention it while off', !/keyed hashing/.test(await digest(page)), await digest(page));
await setKeyedHashing(page, true);
await sleep(300);
check('the digest names it once on', /keyed hashing/.test(await digest(page)), await digest(page));
check('the hint mentions .sivacorignore',
    /\.sivacorignore/.test(await page.locator('#keyed-hashing-hint').innerText()));
await setKeyedHashing(page, false);

// -- import drives it -----------------------------------------------------
// Each import under its own file name, and the wait is for *that* name in the
// result: otherwise an import that never ran would leave the switch where the
// previous one put it, and a check expecting no change would pass untested.
let imports = 0;
const importWith = async (line) => {
    const name = `sivacor-e2e-keyed-${++imports}.yaml`;
    const wf = path.join(os.tmpdir(), name);
    fs.writeFileSync(
        wf,
        `${line}stages:\n  - image_name: rocker/r-ver\n    image_tag: "${TAG}"\n    main_file: main.R\n`
    );
    await page.setInputFiles('#workflow-import-input', wf);
    await page.waitForFunction(
        (n) => /Imported \d+ steps?/.test(document.body.innerText) &&
            document.body.innerText.includes(`from ${n}`),
        name,
        { timeout: 60000 }
    );
    await sleep(300);
};
await page.locator('span.import-title').click();
await sleep(400);
// Fold Advanced first, so "the import opened it" is observable.
await page.locator('summary.advanced-summary').click();
await sleep(300);
await importWith('keyed_hashing: true\n');
check('importing keyed_hashing: true turns it on', await toggle(page).isChecked());
check('and unfolds Advanced',
    (await page.locator('details.advanced-section').getAttribute('open')) !== null);
await importWith('');
check('a file that does not mention it leaves it alone', await toggle(page).isChecked());
await importWith('keyed_hashing: false\n');
check('importing keyed_hashing: false turns it off', !(await toggle(page).isChecked()));

// -- on: a key, offered for download, exported ----------------------------
const on = await submitJob(page, { skipForm: true, keyedHashing: true });
check('on: submit_job accepted it', on.status === 200, `HTTP ${on.status}`);
check('on: the request says keyed_hashing: true', on.sent?.keyed_hashing === true,
    JSON.stringify(on.sent?.keyed_hashing));
const onStatus = await waitTerminal(page);
await sleep(6000); // the download cards follow the status by a poll
check('on: the run succeeds', /success|complete/i.test(onStatus), onStatus);
const onMeta = await folderMeta(on.id);
check('on: the folder records it', onMeta.keyed_hashing === true, JSON.stringify(onMeta.keyed_hashing));
check('on: a key was made', typeof onMeta.hmac_key_file_id === 'string');
check('on: the key is offered as a download',
    (await page.locator('.file-card', { hasText: 'TRO HMAC Key' }).count()) === 1);
const onYaml = await exportedYaml(page);
check('on: the export carries keyed_hashing: true', /^keyed_hashing: true$/m.test(onYaml));

// "Delete & Run New Job" recreates the form while the steps come back from
// localStorage, so a switch that reset here would make the retry look like the
// previous run while signing plain sha256 of the removed data.
await resetToRunner(page);
check('a retry keeps it on', await toggle(page).isChecked());
check('and the digest says so', /keyed hashing/.test(await digest(page)), await digest(page));
await page.reload({ waitUntil: 'networkidle' });
await sleep(2500);
check('so does a reload', await toggle(page).isChecked());

// -- off: plain sha256, no key, nothing exported --------------------------
const off = await submitJob(page, { keyedHashing: false });
check('off: submit_job accepted it', off.status === 200, `HTTP ${off.status}`);
check('off: the request does not send the field', off.sent && !('keyed_hashing' in off.sent),
    JSON.stringify(off.sent?.keyed_hashing));
const offStatus = await waitTerminal(page);
await sleep(6000);
check('off: the run succeeds', /success|complete/i.test(offStatus), offStatus);
const offMeta = await folderMeta(off.id);
check('off: the folder records false', offMeta.keyed_hashing === false, JSON.stringify(offMeta.keyed_hashing));
check('off: no key was made', !('hmac_key_file_id' in offMeta));
check('off: no key download is offered',
    (await page.locator('.file-card', { hasText: 'TRO HMAC Key' }).count()) === 0);
const offYaml = await exportedYaml(page);
check('off: the export does not mention it', !/keyed_hashing/.test(offYaml));
await resetToRunner(page);
check('switching it off is remembered too', !(await toggle(page).isChecked()));

// The reset above left the account with nothing in flight.
await close();
const failed = checks.filter((c) => !c.ok).length;
console.log(`\n${checks.length - failed}/${checks.length} passed`);
process.exit(failed ? 1 : 0);
