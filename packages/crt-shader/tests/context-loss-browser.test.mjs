import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
import {chromium, firefox, webkit} from 'playwright';

test('context loss empties caches and restoration rebuilds the renderer without stale cache hits', {timeout: 120000}, async () => {
  const bundle = await build({entryPoints:[fileURLToPath(new URL('./context-loss-fixture.js', import.meta.url))],bundle:true,write:false,format:'esm'});
  const name = process.env.CRT_TEST_BROWSER || 'chromium';
  const browser = await {chromium, firefox, webkit}[name].launch({headless:true,...(name==='chromium'?{channel:process.env.CRT_TEST_BROWSER_CHANNEL || 'chrome'}:{})});
  try {
    const page = await browser.newPage();
    await page.setContent('<html><body></body></html>');
    await page.addScriptTag({content:bundle.outputFiles[0].text,type:'module'});
    await page.waitForFunction(() => window.verifyContextLoss);
    const result = await page.evaluate(() => window.verifyContextLoss());
    assert(result.runtimeAfter.cacheHits === 0 && result.runtimeAfter.sourceUploads === 1);
    console.log(JSON.stringify({browser:name,...result}));
  } finally { await browser.close(); }
});
