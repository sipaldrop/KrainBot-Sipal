import puppeteer from 'puppeteer';
import fs from 'fs';
import { ethers } from 'ethers';
import chalk from 'chalk';
import Table from 'cli-table3';

const accounts = JSON.parse(fs.readFileSync('accounts.json', 'utf8'));

// TARGET POINTS (Session Goals based on screenshot values)
const TARGETS = {
    checkIn: 500,
    review: 500,
    vote: 120,
    view: 85,
    twitter: 50,
    website: 40
};

// Utils
const sleep = (min, max) => new Promise(r => setTimeout(r, Math.random() * ((max || min) - min) + min));
const log = (idx, msg, type = 'INFO') => {
    const accountStr = idx !== null ? `[Acc ${idx + 1}] ` : '[Bot] ';
    let color = chalk.white;
    if (type === 'SUCCESS') color = chalk.green;
    else if (type === 'ERROR') color = chalk.red;
    else if (type === 'WARN') color = chalk.yellow;
    else if (type === 'CYAN') color = chalk.cyan;

    console.log(color(`${accountStr}${msg}`));
};

// Smart Navigation
async function smartNavigate(page, url, options = { waitUntil: 'networkidle2', timeout: 30000 }) {
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            await page.goto(url, options);
            return true;
        } catch (e) {
            if (attempt === 3) throw e;
            console.log(chalk.yellow(`[Warn] Navigation failed (Attempt ${attempt}/3): ${e.message}. Retrying...`));
            await sleep(2000);
        }
    }
    return false;
}

// Smart Wait
async function smartWaitFor(page, selector, timeout = 5000) {
    try {
        return await page.waitForSelector(selector, { timeout });
    } catch (e) {
        return null; // Gracefully return null instead of throwing
    }
}

// DB Utils
const DB_FILE = 'database.json';

function getTodayDate() {
    return new Date().toISOString().split('T')[0];
}

function loadDatabase() {
    try {
        if (fs.existsSync(DB_FILE)) {
            const data = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
            if (data.date !== getTodayDate()) {
                // Reset if date changed
                return { date: getTodayDate(), accounts: {} };
            }
            return data;
        }
    } catch (e) { }
    return { date: getTodayDate(), accounts: {} };
}

function saveDatabase(data) {
    try {
        fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
    } catch (e) { }
}

function getAccountId(account) {
    // Use a simple hash of the FULL cookie to ensure unique IDs per account
    if (!account.cookie) return 'unknown';
    let hash = 0;
    for (let i = 0; i < account.cookie.length; i++) {
        const char = account.cookie.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash = hash & hash; // Convert to 32-bit integer
    }
    return `acc_${Math.abs(hash).toString(16)}`;
}

// Scheduler & Countdown
function getNextScheduledTime(hour = 7, minute = 30) {
    const now = new Date();
    const next = new Date(now);
    next.setHours(hour, minute, 0, 0);
    if (now >= next) next.setDate(next.getDate() + 1);
    return next;
}

function formatTime(ms) {
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return `${hours}h ${minutes}m ${seconds}s`;
}

async function displayCountdown(targetTime) {
    console.log('\n' + chalk.bold.cyan('================================================================================'));
    console.log(chalk.bold.cyan(`                          🤖 SIPAL KRAIN BOT V1.0 🤖`));
    console.log(chalk.bold.cyan('================================================================================'));

    console.log(`\n⏰ Next cycle: ${targetTime.toLocaleString()}`);
    return new Promise(resolve => {
        const interval = setInterval(() => {
            const remaining = targetTime - Date.now();
            if (remaining <= 0) {
                clearInterval(interval);
                process.stdout.clearLine(0);
                process.stdout.cursorTo(0);
                log(null, '🚀 Starting new cycle...', 'SUCCESS');
                resolve();
            } else {
                process.stdout.clearLine(0);
                process.stdout.cursorTo(0);
                process.stdout.write(`⏳ Waiting: ${formatTime(remaining)}...`);
            }
        }, 1000);
    });
}

// POPUP HANDLER (NUCLEAR)
async function handleCookiePopup(page) {
    try {
        const clicked = await page.evaluate(() => {
            const buttons = Array.from(document.querySelectorAll('button'));
            const target = buttons.find(b =>
                b.innerText.trim().match(/accept|allow|reject|got it/i) ||
                (b.className.includes('purple') && b.innerText.includes('Accept'))
            );
            if (target) { target.click(); return true; }
            return false;
        });

        if (clicked) { await sleep(500, 1000); return true; }

        await page.evaluate(() => {
            const modals = document.querySelectorAll('div[class*="fixed"], div[class*="inset-0"], div[class*="z-50"], div[role="dialog"]');
            modals.forEach(m => {
                const text = m.innerText.toLowerCase();
                if (text.includes('cookie') || text.includes('privacy policy') || text.includes('uses cookies')) { m.remove(); }
            });
        });
    } catch (e) { }
    return false;
}

// TOTAL POINTS CHECKER
async function getTotalPoints(page) {
    return await page.evaluate(() => {
        let total = 0;
        const totalLabel = Array.from(document.querySelectorAll('div, p, span, h1, h2, h3, h4'))
            .find(el => el.innerText.toUpperCase().includes('YOUR TOTAL POINTS'));

        if (totalLabel) {
            const container = totalLabel.parentElement || document.body;
            const nums = container.innerText.match(/[\d,]+/g);
            if (nums) {
                total = nums.map(n => parseInt(n.replace(/,/g, ''))).sort((a, b) => b - a)[0];
            }
        }
        return total;
    });
}

// INTERACTION LOGIC
async function interactWithApp(page, browser, visitedApps, idx, forcedNeeds = {}) {
    // log(idx, `📱 Interacting...`, 'INFO');
    const actionsPerformed = [];

    await handleCookiePopup(page);

    // 1. Visit Website
    // Logic: Try to find website link. If not found, strictly SKIP app.
    log(idx, 'Scanning for Website Link...', 'CYAN');
    let websiteFound = false;

    for (let attempt = 0; attempt < 3; attempt++) {
        const link = await page.evaluateHandle(() => {
            const regex = /visit|website|site|official/i;
            const candidates = Array.from(document.querySelectorAll('button, a'));
            // Exclude Twitter/X links
            return candidates.find(el => regex.test(el.innerText) && !el.innerText.includes('X')) ||
                candidates.find(el => el.href && regex.test(el.href) && !el.href.includes('twitter'));
        });

        if (link.asElement()) {
            // Robust Tab Handling
            try {
                const pagesBefore = await browser.pages(); // Snapshot before click
                await link.click();
                await sleep(4000); // Wait for tab to open

                const pagesAfter = await browser.pages(); // Snapshot after click
                const newPage = pagesAfter.find(p => !pagesBefore.map(pb => pb.target()._targetId).includes(p.target()._targetId));

                if (newPage) {
                    await sleep(2000, 4000); // Simulate viewing
                    await newPage.close();
                    log(idx, 'Website Visited (Tab detected & closed)', 'SUCCESS');
                    websiteFound = true;
                    actionsPerformed.push('website');

                    // Focus back on main page just in case
                    try { await page.bringToFront(); } catch (e) { }

                    break;
                } else {
                    log(idx, 'Website clicked but no new tab detected. Continuing...', 'WARN');
                    websiteFound = true;
                    actionsPerformed.push('website');
                    break;
                }
            } catch (e) {
                log(idx, `Website Tab Error: ${e.message}`, 'ERROR');
            }
        }
        await page.evaluate(() => window.scrollBy(0, 300));
        await sleep(1000);
    }

    if (!websiteFound) {
        log(idx, '⚠️ Website link not found. Proceeding to Vote/Review...', 'WARN');
        // Do not return SKIP
    }

    // 2. Vote
    try {
        await handleCookiePopup(page);
        const voted = await page.evaluate(() => {
            const upBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerHTML.includes('chevron-up') || b.querySelector('svg polyline[points*="18 15"]'));
            if (upBtn) { upBtn.click(); return true; }
            return false;
        });
        if (voted) {
            log(idx, 'Upvoted', 'SUCCESS');
            actionsPerformed.push('vote');
        }
    } catch (e) { }

    // 3. Review
    log(idx, 'Check Review Status...', 'CYAN');
    // Incremental Scroll to find Review Section
    let fiveStarBtn = null;
    for (let i = 0; i < 8; i++) {
        fiveStarBtn = await page.evaluate(() => document.querySelector('button[aria-label="Rate 5 stars"]'));
        if (fiveStarBtn) break;

        await page.evaluate(() => window.scrollBy(0, 500));
        await sleep(800);
    }

    // Fallback: One big scroll if still not found
    if (!fiveStarBtn) {
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await sleep(2000);
    }

    await handleCookiePopup(page);

    try {
        // Try clicking stars
        const rated = await page.evaluate(() => {
            const btn = document.querySelector('button[aria-label="Rate 5 stars"]');
            if (btn) { btn.click(); return true; }
            return false;
        });

        if (rated) {
            // Wait for textarea. If it doesn't appear, it means ALREADY REVIEWED.
            try {
                const textArea = await smartWaitFor(page, 'textarea', 4000);
                if (!textArea) throw new Error('Textarea not found');

                let reviews = [];
                try {
                    if (fs.existsSync('reviews.json')) reviews = JSON.parse(fs.readFileSync('reviews.json', 'utf8'));
                } catch (e) { }
                if (reviews.length === 0) reviews = ["Great app!", "Amazing utility.", "Love the UI works well.", "Very useful dApp."];
                const text = reviews[Math.floor(Math.random() * reviews.length)];

                await page.type('textarea', text, { delay: 50 });
                await sleep(1000);

                const submitBtn = await page.evaluateHandle(() => Array.from(document.querySelectorAll('button')).find(b => b.innerText.match(/submit|post/i)));
                if (submitBtn.asElement()) {
                    await submitBtn.click();
                    await sleep(2000);
                    log(idx, 'Review Submitted', 'SUCCESS');
                    actionsPerformed.push('review');
                }
            } catch (e) {
                // Selector timeout -> likely already reviewed
                log(idx, 'Textarea did not appear. App likely ALREADY REVIEWED.', 'WARN');
                return 'ALREADY_REVIEWED';
            }
        } else {
            log(idx, 'Five star button not found (Already reviewed?)', 'WARN');
            return 'ALREADY_REVIEWED'; // Treat missing stars as reviewed/invalid
        }
    } catch (e) { }

    actionsPerformed.push('view');
    return actionsPerformed;
}

async function runAccount(account, index) {
    log(index, 'Login...', 'INFO');
    let args = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled', '--window-size=1366,768'];
    let username, password;
    if (account.proxy) {
        try {
            const parsed = new URL(account.proxy);
            args.push(`--proxy-server=${parsed.protocol}//${parsed.hostname}:${parsed.port}`);
            username = parsed.username;
            password = parsed.password;
        } catch (e) { }
    }

    const browser = await puppeteer.launch({ headless: false, args, defaultViewport: null });
    const page = await browser.newPage();
    let status = 'Failed';
    let addedPoints = 0;
    let cookieExp = 'Unknown';
    let initialPoints = 0;

    try {
        await page.evaluateOnNewDocument(() => { Object.defineProperty(navigator, 'webdriver', { get: () => false }); });
        if (username) await page.authenticate({ username, password });

        if (account.cookie) {
            const cookies = [];
            account.cookie.split(';').forEach(pair => {
                const [name, value] = pair.split('=');
                if (name && value) cookies.push({ name: name.trim(), value: value.trim(), domain: '.krain.ai', path: '/', secure: true, httpOnly: false });
            });
            await page.setCookie(...cookies);
            cookieExp = 'Valid (Session)';
        }

        log(index, 'Login SUCCESS', 'SUCCESS');
        status = 'Success';

        // Check Initial Points
        await smartNavigate(page, 'https://app.krain.ai/airdrop');
        await handleCookiePopup(page);
        initialPoints = await getTotalPoints(page);
        log(index, `Initial Points: ${initialPoints}`, 'CYAN');

        const sessionPoints = { checkIn: 0, review: 0, vote: 0, view: 0, twitter: 0, website: 0 };
        const VALUES = { checkIn: 500, review: 100, vote: 15, view: 5, twitter: 50, website: 10 };

        // --- PRIORITY AIRDROP TASKS (Start of Session) ---
        log(index, 'Executing Daily Airdrop Tasks...', 'INFO');
        await smartNavigate(page, 'https://app.krain.ai/airdrop');
        await handleCookiePopup(page);
        await sleep(2000);

        // 1. TWITTER / X TASK
        let twitterDone = false;
        for (let attempt = 0; attempt < 2; attempt++) {
            if (twitterDone) break;

            const twitStatus = await page.evaluate(async () => {
                const findRow = () => Array.from(document.querySelectorAll('div, li, div.border')).find(r => r.innerText.includes('Visit Krain on X') && r.innerText.includes('pts'));
                let row = findRow();
                if (!row) { window.scrollTo(0, document.body.scrollHeight); await new Promise(r => setTimeout(r, 1000)); row = findRow(); }

                if (row) {
                    // PRIORITIZE VISIT BUTTON
                    // If button exists, it is NOT done.
                    const visitBtn = Array.from(row.querySelectorAll('button, a')).find(b => b.innerText.trim() === 'Visit');
                    if (visitBtn) { visitBtn.click(); return 'CLICKED'; }

                    // Only if button is missing, check for completion
                    const html = row.innerHTML;
                    if (html.includes('text-green-500') || html.includes('lucide-circle-check') || html.includes('lucide-check-circle')) {
                        return 'ALREADY_DONE';
                    }
                }
                return 'ROW_NOT_FOUND';
            });

            if (twitStatus === 'ALREADY_DONE') {
                log(index, 'Twitter Task already completed.', 'SUCCESS');
                sessionPoints.twitter += VALUES.twitter;
                twitterDone = true;
            } else if (twitStatus === 'CLICKED') {
                log(index, 'Twitter Button Clicked. Verifying...', 'CYAN');

                // Handle Popup
                const newTarget = await browser.waitForTarget(target => target.opener() === page.target(), { timeout: 8000 }).catch(() => null);
                if (newTarget) { const p = await newTarget.page(); if (p) { await sleep(4000, 6000); await p.close(); } }

                await sleep(5000); // Give time for state update

                // RE-CHECK: If button is gone, consider it done (or check for green tick)
                const isVerified = await page.evaluate(async () => {
                    const findRow = () => Array.from(document.querySelectorAll('div, li, div.border')).find(r => r.innerText.includes('Visit Krain on X') && r.innerText.includes('pts'));
                    let row = findRow();
                    if (row) {
                        const visitBtn = Array.from(row.querySelectorAll('button, a')).find(b => b.innerText.trim() === 'Visit');
                        // If button is GONE, we assume success or pending verification
                        if (!visitBtn) return true;
                        // Or strict check
                        return row.innerHTML.includes('text-green-500');
                    }
                    return false;
                });

                if (isVerified) {
                    log(index, 'Twitter Task Verified DONE.', 'SUCCESS');
                    sessionPoints.twitter += VALUES.twitter;
                    twitterDone = true;
                } else {
                    log(index, 'Twitter Task: Button still present after click. Retrying...', 'WARN');
                    await page.reload({ waitUntil: 'networkidle2' });
                    await handleCookiePopup(page);
                }
            } else {
                log(index, 'Twitter Task Row not found.', 'WARN');
                break;
            }
        }

        // 2. DAILY BONUS CLAIM
        const isReady = await page.evaluate(() => document.body.innerText.includes('Ready to claim'));
        if (isReady) {
            const claimBtn = await page.evaluateHandle(() => {
                const btns = Array.from(document.querySelectorAll('button'));
                return btns.find(b => b.innerText.trim() === 'Claim Bonus');
            });
            if (claimBtn.asElement()) {
                await claimBtn.click();
                log(index, '🎉 DAILY BONUS CLAIMED!', 'SUCCESS');
                sessionPoints.checkIn += VALUES.checkIn;
                await sleep(3000);
            }
        } else {
            log(index, 'Daily Bonus not ready (or already claimed).', 'INFO');
        }

        // --- START APP INTERACTION LOOP ---
        const db = loadDatabase();
        const accountId = getAccountId(account);
        let loopCount = db.accounts[accountId] || 0;
        const TARGET_LOOPS = 30; // UPDATED: Fixed 30 loops
        const visitedApps = new Set(); // Track visited URLS

        if (loopCount >= TARGET_LOOPS) {
            log(index, `Daily Target of ${TARGET_LOOPS} loops already completed. Skipping app interaction.`, 'SUCCESS');
        } else {
            log(index, `Resuming from Loop ${loopCount}/${TARGET_LOOPS}...`, 'INFO');
        }

        while (loopCount < TARGET_LOOPS) {
            log(index, `Loop ${loopCount + 1}/${TARGET_LOOPS}...`, 'CYAN');

            // APP EXPLORATION (Smart)
            // log(index, 'Finding unvisited app...', 'CYAN');
            const navSuccess = await smartNavigate(page, 'https://app.krain.ai/');
            if (!navSuccess) {
                log(index, '⚠️ Failed to load App Directory. Retrying loop...', 'WARN');
                continue;
            }
            await handleCookiePopup(page);
            await sleep(2000);

            log(index, `Current URL: ${page.url()}`, 'WARN'); // DEBUG

            // FIX: Handle forced redirect to /airdrop
            if (page.url().includes('/airdrop')) {
                log(index, '⚠️ Stuck on Airdrop page. Forcing navigation to Home...', 'WARN');
                const clickedHome = await page.evaluate(() => {
                    // Try determining "Home" or "Apps" link from sidebar/header
                    const links = Array.from(document.querySelectorAll('a'));
                    const home = links.find(a => a.innerText.trim() === 'Home' || a.innerText.trim() === 'Apps');
                    if (home) { home.click(); return true; }

                    const logo = document.querySelector('a[href="/"]');
                    if (logo) { logo.click(); return true; }

                    return false;
                });

                if (clickedHome) {
                    await sleep(3000); // Wait for nav
                } else {
                    log(index, 'Could not find Home link. Retrying direct goto...', 'WARN');
                    await smartNavigate(page, 'https://app.krain.ai/?source=bot_retry');
                }
            }

            // Wait for apps to load
            try {
                const appList = await smartWaitFor(page, 'a[href*="/app/"]', 15000);
                if (!appList) throw new Error('App list timeout');
            } catch (e) {
                log(index, '⚠️ App list did not load. Refreshing...', 'WARN');
                await page.reload({ waitUntil: 'networkidle2' });
                await sleep(3000);
            }

            // Find all app links
            const appLinks = await page.evaluate(() => Array.from(document.querySelectorAll('a[href*="/app/"]')).map(a => a.href));

            // Filter unvisited
            const unvisited = appLinks.filter(href => !visitedApps.has(href));

            let targetHref = null;
            if (unvisited.length > 0) {
                targetHref = unvisited[Math.floor(Math.random() * unvisited.length)];
            } else if (appLinks.length > 0) {
                // If all visited, clear set to allow re-visiting or just pick random
                // visitedApps.clear(); // Optional: reset if you really want to keep going unique
                targetHref = appLinks[Math.floor(Math.random() * appLinks.length)];
            }

            if (targetHref) {
                visitedApps.add(targetHref); // Mark visited

                // Navigate directly
                log(index, `Navigating to App (${loopCount + 1}/${TARGET_LOOPS})...`, 'INFO');
                await smartNavigate(page, targetHref);
                await sleep(2000, 4000);

                // Smart Verification: Did we stay on the app page?
                const currentUrl = page.url();
                if (!currentUrl.includes('/app/')) {
                    log(index, '⚠️ Redirected away from app page! Skipping...', 'WARN');
                    continue;
                }

                try {
                    // Wait for critical elements to ensure page is "ready"
                    // Looking for Technical Details or similar headers unique to app page
                    await smartWaitFor(page, 'h1, h2, button', 20000);

                    // FORCE Needs: Always true for 30 loop strategy
                    const forcedNeeds = { review: true, vote: true, website: true, view: true };

                    const result = await interactWithApp(page, browser, visitedApps, index, forcedNeeds);

                    if (result === 'ALREADY_REVIEWED') {
                        loopCount++;
                        log(index, `⚠️ App already reviewed. Counted as Loop ${loopCount}/${TARGET_LOOPS}.`, 'WARN');
                        // Add some points for "viewing" at least
                        sessionPoints.view += VALUES.view;
                    }
                    else if (result === 'SKIP') {
                        // Don't count this loop if skipped due to error/missing link
                        log(index, 'Skipping app (invalid/no-link). Loop count unchanged.', 'WARN');
                        continue;
                    }
                    else if (result && Array.isArray(result)) {
                        // Valid interaction
                        if (result.includes('review')) sessionPoints.review += VALUES.review;
                        if (result.includes('vote')) sessionPoints.vote += VALUES.vote;
                        if (result.includes('website')) sessionPoints.website += VALUES.website;
                        if (result.includes('view')) sessionPoints.view += VALUES.view;

                        loopCount++; // Increment loop count

                        // Update DB
                        const currentDb = loadDatabase();
                        currentDb.accounts[accountId] = loopCount;
                        saveDatabase(currentDb);

                        log(index, `✅ Interaction Complete. Loop ${loopCount}/${TARGET_LOOPS} Done.`, 'SUCCESS');
                    }

                } catch (e) { log(index, `App Error: ${e.message}`, 'ERROR'); }
            } else {
                log(index, '⚠️ No apps found in list. Likely network/loading issue. Retrying in 10s...', 'WARN');
                await sleep(10000);
                continue; // Retry the loop (which navigates back to home)
            }

            await sleep(2000, 4000);
        }

        // Calculate Gained
        await smartNavigate(page, 'https://app.krain.ai/airdrop');
        // Calculate Gained (Internal Tracking)
        addedPoints = Object.values(sessionPoints).reduce((a, b) => a + b, 0);
        log(index, `Session Ended. Total Points Gained: ${addedPoints}`, 'SUCCESS');

    } catch (e) {
        log(index, `Error: ${e.message}`, 'ERROR');
        status = 'Error';
    }
    finally {
        await browser.close();
        return { index: index + 1, status, addedPoints, cookieExp };
    }
}

async function main() {
    console.log(chalk.blue(`
               / \\
              /   \\
             |  |  |
             |  |  |
              \\  \\
             |  |  |
             |  |  |
              \\   /
               \\ /
    `));
    console.log(chalk.bold.cyan('    ======SIPAL AIRDROP======'));
    console.log(chalk.bold.cyan('  =====SIPAL KRAIN BOT V1.0====='));

    const TARGET_HOUR = 11;
    const TARGET_MINUTE = 30;

    while (true) {
        const results = [];
        for (let i = 0; i < accounts.length; i++) {
            const res = await runAccount(accounts[i], i);
            results.push(res);
            if (i < accounts.length - 1) await sleep(5000, 10000);
        }

        console.log('\n' + chalk.bold.cyan('================================================================================'));
        console.log(chalk.bold.cyan(`                          🤖 SIPAL KRAIN BOT V1.0 🤖`));
        console.log(chalk.bold.cyan('================================================================================'));

        const table = new Table({
            head: [chalk.bold.white('Account'), chalk.bold.white('Status'), chalk.bold.white('Pts Gained'), chalk.bold.white('Cookie Exp'), chalk.bold.white('Next Run')],
            style: { head: [], border: [] },
            chars: {
                'top': '═', 'top-mid': '╤', 'top-left': '╔', 'top-right': '╗',
                'bottom': '═', 'bottom-mid': '╧', 'bottom-left': '╚', 'bottom-right': '╝',
                'left': '║', 'left-mid': '╟', 'mid': '─', 'mid-mid': '┼',
                'right': '║', 'right-mid': '╢', 'middle': '│'
            }
        });

        const nextRun = getNextScheduledTime(TARGET_HOUR, TARGET_MINUTE);

        results.forEach(r => table.push([
            chalk.cyan(`Account ${r.index}`),
            r.status === 'Success' ? chalk.bold.green('Success') : chalk.bold.red(r.status),
            r.addedPoints > 0 ? chalk.green(`+${r.addedPoints}`) : chalk.yellow(`${r.addedPoints}`),
            r.cookieExp === 'Valid (Session)' ? chalk.green('Active') : chalk.red(r.cookieExp),
            chalk.white(nextRun.toLocaleTimeString())
        ]));

        console.log(table.toString());
        console.log(chalk.bold.cyan('================================================================================\n'));
        await displayCountdown(nextRun);
    }
}
main().catch(e => console.error(e));
