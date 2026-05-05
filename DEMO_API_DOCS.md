# Restaurant AI — Demo Voice API Integration Guide

## Overview

This API lets you embed a **voice-powered AI ordering assistant** into any website. Visitors can speak or type to place restaurant orders — same AI flow as a real phone call, no Twilio or phone number needed.

**Base URL:** `https://res-ai-chi.vercel.app`

---

## Quick Start

### 1. Start a session

```javascript
const res = await fetch('https://res-ai-chi.vercel.app/api/demo/start', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' }
});
const data = await res.json();
// data.sessionId  → save this for all subsequent calls
// data.reply      → greeting text ("Welcome to our restaurant!...")
// data.audioUrl   → URL to MP3 audio of the greeting (or null)
```

### 2. Send user messages

```javascript
const res = await fetch('https://res-ai-chi.vercel.app/api/demo/chat', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    sessionId: 'demo_abc123...',
    text: 'I want two burgers'
  })
});
const data = await res.json();
// data.reply       → AI response text
// data.audioUrl    → URL to MP3 audio of the response (or null)
// data.intent      → detected intent (e.g. "order_item", "menu_inquiry")
// data.cartSummary → current cart state (items, total)
```

### 3. Play audio response

```javascript
if (data.audioUrl) {
  const audio = new Audio('https://res-ai-chi.vercel.app' + data.audioUrl);
  audio.play();
}
```

### 4. End session (cleanup)

```javascript
await fetch('https://res-ai-chi.vercel.app/api/demo/end', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ sessionId: 'demo_abc123...' })
});
```

---

## API Reference

### `POST /api/demo/start`

Start a new demo session. Returns a greeting and session ID.

**Request:** No body required.

**Response:**
```json
{
  "sessionId": "demo_8a3f1b2c4d5e6f...",
  "reply": "Welcome to our restaurant! I am an AI assistant. Tell me what you would like to order.",
  "audioUrl": "/api/demo/audio/abc123token",
  "cartSummary": null
}
```

---

### `POST /api/demo/chat`

Send a user message and get the AI response.

**Request:**
```json
{
  "sessionId": "demo_8a3f1b2c4d5e6f...",
  "text": "I want two burgers and a lemonade"
}
```

**Response:**
```json
{
  "sessionId": "demo_8a3f1b2c4d5e6f...",
  "reply": "Got it, 2 Classic Burger. Anything else?",
  "audioUrl": "/api/demo/audio/def456token",
  "intent": "order_item",
  "cartSummary": {
    "items_text": "2 Classic Burger",
    "items": [...],
    "total": "17.98",
    "item_count": 1
  }
}
```

**Possible intents returned:**
| Intent | Meaning |
|---|---|
| `order_item` | User ordered a menu item |
| `menu_inquiry` | User asked to see the menu |
| `category_inquiry` | User asked about a specific category |
| `item_inquiry` | User asked about a specific item |
| `provide_info` | User gave their name or phone |
| `confirm_order` | User confirmed their order |
| `general_question` | General question or "no" to "anything else?" |
| `order_placed` | Order was finalized and saved |

---

### `GET /api/demo/audio/:token`

Fetch generated audio (MP3) for a response. The `token` comes from `audioUrl` in the chat response.

**Response:** `audio/mpeg` binary (MP3 file)

> Audio tokens expire after 5 minutes. Always use the URL from the latest response.

---

### `POST /api/demo/end`

End and cleanup a demo session.

**Request:**
```json
{
  "sessionId": "demo_8a3f1b2c4d5e6f..."
}
```

**Response:**
```json
{
  "ok": true
}
```

---

## Error Handling

| Status | Meaning | Action |
|---|---|---|
| `400` | Missing `sessionId` or `text` | Check your request body |
| `404` | Session expired or not found | Call `/start` to create a new session |
| `429` | Turn limit reached (max 30 turns) | Call `/start` for a new session |
| `500` | Server error | Retry or check server logs |

---

## Session Limits

- **Session TTL:** 30 minutes (auto-expires)
- **Max turns per session:** 30
- **Audio token TTL:** 5 minutes

---

## Full Integration Example (JavaScript)

```html
<script>
const API_BASE = 'https://res-ai-chi.vercel.app';
let sessionId = null;

// Start a session
async function startDemo() {
  const res = await fetch(`${API_BASE}/api/demo/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  });
  const data = await res.json();
  sessionId = data.sessionId;

  showMessage('assistant', data.reply);
  playAudio(data.audioUrl);
}

// Send a message
async function sendMessage(text) {
  if (!sessionId) await startDemo();

  const res = await fetch(`${API_BASE}/api/demo/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, text })
  });

  if (res.status === 404) {
    // Session expired, restart
    await startDemo();
    return;
  }

  const data = await res.json();

  showMessage('assistant', data.reply);
  playAudio(data.audioUrl);

  // Show cart if items exist
  if (data.cartSummary) {
    showCart(data.cartSummary.items_text, data.cartSummary.total);
  }
}

// Play audio response
function playAudio(audioUrl) {
  if (!audioUrl) return;
  const audio = new Audio(API_BASE + audioUrl);
  audio.play().catch(() => {
    // Fallback: use browser TTS if audio blocked
    // (requires prior user interaction to unlock audio)
  });
}

// Optional: use browser mic for voice input
function startListening() {
  const recognition = new (window.SpeechRecognition || window.webkitSpeechRecognition)();
  recognition.lang = 'en-US';
  recognition.onresult = (e) => {
    const transcript = e.results[0][0].transcript;
    sendMessage(transcript);
  };
  recognition.start();
}

function showMessage(role, text) {
  // Your UI logic here
  console.log(`[${role}] ${text}`);
}

function showCart(items, total) {
  console.log(`Cart: ${items} — $${total}`);
}
</script>
```

---

## Voice Input (Browser Mic)

To let users speak instead of type, use the **Web Speech API** (works in Chrome, Edge, Safari):

```javascript
const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const recognition = new SpeechRecognition();
recognition.lang = 'en-US';
recognition.continuous = false;

recognition.onresult = (event) => {
  const transcript = event.results[0][0].transcript;
  sendMessage(transcript); // Send spoken text to the API
};

// Call this on mic button click
function onMicClick() {
  recognition.start();
}
```

> **Note:** Browser speech recognition requires HTTPS in production (works on localhost for testing).

---

## Typical Conversation Flow

```
1. AI:   "Welcome to our restaurant! Tell me what you would like to order."
2. User: "What do you have?"
3. AI:   "We have Main Course, Appetizer, Beverage, Dessert. Which category?"
4. User: "What beverages do you have?"
5. AI:   "In Beverage, we have Cola - $2.99, Lemonade - $3.49, Iced Tea - $2.99..."
6. User: "I want two lemonades"
7. AI:   "Got it, 2 Lemonade. Anything else?"
8. User: "No"
9. AI:   "Before I confirm, may I have your name?"
10. User: "John"
11. AI:   "Thank you, John. What's your phone number?"
12. User: "123-456-7890"
13. AI:   "Your order is: 2 Lemonade. Is that correct?"
14. User: "Yes"
15. AI:   "Your order has been confirmed! Order ID is ORD-20260505-1234. Total: $6.98."
```

---

## Tech Stack

| Component | Technology |
|---|---|
| AI Brain | OpenAI GPT-3.5 (intent) + GPT-4 (responses) |
| Voice Output | OpenAI TTS API (`nova` voice) |
| Voice Input | Browser Web Speech API (client-side, free) |
| Database | Supabase (PostgreSQL) |
| Backend | Node.js / Express |

---

## CORS

CORS is enabled for all origins. If you need to restrict it, update `server/index.js`:

```javascript
app.use(cors({ origin: 'https://your-website.com' }));
```

---

## Deployment

The API is deployed on Vercel at:

```
https://res-ai-chi.vercel.app
```

- Dashboard: `https://res-ai-chi.vercel.app/` (order management)
- Demo API: `https://res-ai-chi.vercel.app/api/demo/...` (voice ordering)
- Audio URLs are relative paths — prepend `https://res-ai-chi.vercel.app` when calling from an external site
