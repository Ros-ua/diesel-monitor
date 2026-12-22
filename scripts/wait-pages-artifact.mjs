// Pages upload can finish before its artifact is visible to the deploy service.
// Wait for this run's exact upload ID; never retry the deployment itself.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NAME = 'github-pages';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function waitForPagesArtifact({
  apiUrl, repository, runId, artifactId, token,
  fetchFn = fetch, sleep = pause,
}) {
  if (apiUrl !== 'https://api.github.com' || !/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(repository || '') ||
      !/^\d+$/.test(runId || '') || !/^\d+$/.test(artifactId || '') || !token) {
    throw new Error('Invalid Pages artifact gate environment');
  }
  const url = `${apiUrl}/repos/${repository}/actions/runs/${runId}/artifacts?name=${NAME}&per_page=100`;
  await sleep(10_000); // Minimum settle time even if REST is already consistent.
  for (let attempt = 1; attempt <= 6; attempt++) {
    let data;
    let transient;
    try {
      const response = await fetchFn(url, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'diesel-monitor-pages-artifact',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) data = await response.json();
      else if (response.status === 404 || response.status >= 500) transient = `HTTP ${response.status}`;
      else throw Object.assign(new Error(`Pages artifact lookup HTTP ${response.status}`), { fatal: true });
    } catch (error) {
      if (error.fatal) throw error;
      // Do not write response bodies, headers, or request details into logs.
      transient = 'network or invalid JSON';
    }
    if (!transient) {
      if (!data || !Array.isArray(data.artifacts) || data.total_count !== data.artifacts.length) {
        throw new Error('Unexpected artifact list; refusing deployment');
      }
      if (data.artifacts.length > 1) throw new Error('Multiple Pages artifacts; refusing deployment');
      if (data.artifacts.length === 1) {
        const a = data.artifacts[0];
        if (a.name !== NAME || String(a.id) !== artifactId ||
            String(a.workflow_run?.id) !== runId || a.expired !== false ||
            !Number.isSafeInteger(a.size_in_bytes) || a.size_in_bytes <= 0) {
          throw new Error('Unexpected Pages artifact; refusing deployment');
        }
        console.log(`Verified current run ${runId} artifact ${artifactId} (${a.size_in_bytes} bytes)`);
        // REST and deploy-pages use different metadata backends. Brief additional
        // grace reduces propagation risk, but can't guarantee Twirp visibility.
        await sleep(5_000);
        return;
      }
    }
    console.log(`Pages artifact not visible yet (attempt ${attempt}/6: ${transient || 'empty list'})`);
    if (attempt < 6) await sleep(5_000);
  }
  throw new Error('Current Pages artifact not visible after bounded wait; refusing deployment');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  waitForPagesArtifact({
    apiUrl: process.env.GITHUB_API_URL,
    repository: process.env.GITHUB_REPOSITORY,
    runId: process.env.GITHUB_RUN_ID,
    artifactId: process.env.PAGES_ARTIFACT_ID,
    token: process.env.GH_TOKEN,
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
