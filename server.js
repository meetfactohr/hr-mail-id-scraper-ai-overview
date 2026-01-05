const express = require('express');
const multer = require('multer');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const csv = require('csv-parser');
const fs = require('fs');
const path = require('path');
const { createObjectCsvWriter } = require('csv-writer');

puppeteer.use(StealthPlugin());
const app = express();
const upload = multer({ dest: 'uploads/' });

if (!fs.existsSync('results')) fs.mkdirSync('results');

app.use(express.static('public'));
app.use(express.json());

// Real-time Status Updates
let clients = [];
app.get('/status', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    const clientId = Date.now();
    clients.push({ id: clientId, res });
    req.on('close', () => clients = clients.filter(c => c.id !== clientId));
});

function sendUpdate(msg, type = 'progress') {
    clients.forEach(c => c.res.write(`data: ${JSON.stringify({ type, message: msg })}\n\n`));
}

// --- SENIOR LOGIC: CAPTCHA RECOVERY HELPER ---
async function solveAndRecover(page) {
    if (page.url().includes("google.com/sorry/index")) {
        sendUpdate("CAPTCHA detected! Please solve it in the browser.", "captcha");
        
        // 1. Wait until the URL no longer contains "sorry" (The refresh happens here)
        await page.waitForFunction(() => !window.location.href.includes("sorry/index"), { timeout: 0 });
        
        // 2. After solving, Google refreshes. We must wait for the page to stabilize.
        sendUpdate("CAPTCHA Solved! Waiting for Search Results...");
        await page.waitForSelector('#search', { timeout: 30000 }).catch(() => console.log("Timeout waiting for #search, continuing anyway..."));
        
        // 3. Give AI Overview 3 seconds to "stream" into the page after refresh
        await new Promise(r => setTimeout(r, 3000));
    }
}

// --- SCRAPER ENGINE ---
async function runScraper(companies) {
    const browser = await puppeteer.launch({ 
        headless: false, 
        args: ['--start-maximized', '--no-sandbox', '--disable-blink-features=AutomationControlled'] 
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    
    const rawData = [];

    for (let i = 0; i < companies.length; i++) {
        const company = companies[i];
        sendUpdate(`Analyzing (${i + 1}/${companies.length}): ${company}`);

        try {
            // Updated Query: Looking for AI Overview data (Name + Mail ID)
            const query = `${company} Hr manager mail id`;
            await page.goto(`https://www.google.com/search?q=${encodeURIComponent(query)}`, { waitUntil: 'domcontentloaded' });

            // TRIGGER CAPTCHA LOGIC
            await solveAndRecover(page);

            // EXTRACTION LOGIC (Extracting from AI Overview or Snippets)
            const result = await page.evaluate(() => {
                // Find AI Overview or fallback to top result
                const aiBlock = Array.from(document.querySelectorAll('div')).find(el => 
                    el.innerText.includes('AI Overview') || el.getAttribute('data-ghm')
                );
                const text = aiBlock ? aiBlock.innerText : document.body.innerText;
                
                // Email Extraction
                const emailMatch = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g);
                const email = emailMatch ? emailMatch[0] : "N/A";

                // Name Extraction (Heuristic)
                let name = "N/A";
                const lines = text.split('\n');
                for (let line of lines) {
                    if (line.toLowerCase().includes("hr manager") || line.toLowerCase().includes("contact")) {
                        name = line.replace(/AI Overview|HR Manager|Contact|:|Email/gi, '').trim();
                        break;
                    }
                }
                return { email, name };
            });

            // Domain Finder
            let foundDomain = await page.evaluate(() => {
                const links = Array.from(document.querySelectorAll('#search a'));
                for (const link of links) {
                    if (link.href && !/google|linkedin|facebook|youtube/.test(link.href)) {
                        try { return new URL(link.href).hostname.replace('www.', ''); } catch(e) {}
                    }
                }
                return "N/A";
            });

            rawData.push({
                company,
                domain: foundDomain,
                name: result.name,
                email: result.email,
                link: page.url()
            });

            // Random Human Delay
            await new Promise(r => setTimeout(r, 2000 + Math.random() * 2000));

        } catch (e) { console.error(e); }
    }

    await browser.close();
    return rawData;
}

// --- ROUTES ---
app.post('/upload', upload.single('csvfile'), (req, res) => {
    const companies = [];
    fs.createReadStream(req.file.path).pipe(csv())
        .on('data', (row) => { 
            const name = Object.values(row)[0];
            if(name) companies.push(name.trim()); 
        })
        .on('end', async () => {
            const results = await runScraper(companies);
            const fileName = `results_${Date.now()}.csv`;
            const filePath = path.join(__dirname, 'results', fileName);

            const writer = createObjectCsvWriter({
                path: filePath,
                header: [
                    {id: 'company', title: 'Company'},
                    {id: 'domain', title: 'Domain'},
                    {id: 'name', title: 'Contact Person'},
                    {id: 'email', title: 'Email ID'},
                    {id: 'link', title: 'Source URL'}
                ]
            });

            await writer.writeRecords(results);
            res.json({ success: true, data: results, downloadUrl: `/download/${fileName}` });
            fs.unlinkSync(req.file.path); // Clean up
        });
});

app.get('/download/:file', (req, res) => res.download(path.join(__dirname, 'results', req.params.file)));

app.listen(2000, () => console.log('Server running: http://localhost:2000'));
