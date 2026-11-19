const fs = require('fs');
const env = fs.readFileSync('.env', 'utf8');
const keyLine = env.split('\n').find(l => l.startsWith('GEMINI_API_KEY=') || l.startsWith('GEMINI_KEYS='));
const keys = keyLine.split('=')[1].trim().replace(/^['"]|['"]$/g, '').split(',').map(k => k.trim());
const key = keys[1];

async function run() {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=' + key, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            contents: [
                { role: 'user', parts: [{ text: 'Calculate 2+2' }] },
                { role: 'model', parts: [{ functionCall: { name: 'add', args: { a: 2, b: 2 } } }] },
                { role: 'user', parts: [
                    { functionResponse: { name: 'add', response: { content: { result: 4 } } } },
                    { text: 'Based on above, what is the answer?' }
                ]}
            ]
        })
    });
    const d = await res.json();
    console.log('Status:', res.status);
    console.log('Result:', JSON.stringify(d, null, 2));
}
run();
