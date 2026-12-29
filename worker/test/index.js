// Entry point so that `node --test worker/test/` works on every Node version (newer Node treats a directory
// argument as a module path instead of recursing into it). The individual *.test.js files can also be run alone.
import './pricing.test.js';
import './units.test.js';
import './flows.test.js';
import './cron.test.js';
import './guest-extras.test.js';
import './test-emails.test.js';
import './lively-emails.test.js';
import './owner-fee.test.js';
import './owner-events.test.js';
import './client.test.js';
import './code-schedule.test.js';
import './subscribers.test.js';
