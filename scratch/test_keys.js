const fs = require('fs');
const env = fs.readFileSync('.env', 'utf8');
const keyLine = env.split('\n').find(l => l.startsWith('GEMINI_API_KEY=') || l.startsWith('GEMINI_KEYS='));
const keys = keyLine.split('=')[1].trim().replace(/^['"]|['"]$/g, '').split(',').map(k => k.trim());

async function checkAll() {
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        try {
            const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=' + k, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ role: 'user', parts: [{ text: 'hi' }] }]
                })
            });
            console.log(`Key ${i+1}: status=${res.status}`);
        } catch (e) {
            console.log(`Key ${i+1}: error=${e.message}`);
        }
    }
}
checkAll();
