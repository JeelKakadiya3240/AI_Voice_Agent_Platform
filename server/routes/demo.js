const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const supabase = require('../config/supabase');
const { handleCustomerQuery, detectIntent, getMenuContext } = require('../services/aiAgent');
const { lookupMenuItem, validateMenuItemById } = require('../services/menuLookup');
const { extractCustomerInfo } = require('../services/customerInfoExtractor');
const { formatCategoriesForAI, getMenuItemsByCategory, formatMenuByCategoryForAI } = require('../services/menuCategories');
const {
  getCart,
  addItemToCart,
  removeLastItemFromCart,
  getCartSummary,
  updateCartStatus,
  clearCart,
  getCartItemsForOrder,
  setCustomerInfo,
  getCustomerInfo,
  isCustomerInfoComplete,
  CartStatus
} = require('../services/cartState');
const openaiTts = require('../services/openaiTts');
require('dotenv').config();

// In-memory conversation store for demo sessions (keyed by sessionId)
const demoConversations = new Map();

// Session TTL: 30 minutes
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_TURNS = 30;

function getSession(sessionId) {
  const session = demoConversations.get(sessionId);
  if (!session) return null;
  if (Date.now() - session.createdAt > SESSION_TTL_MS) {
    demoConversations.delete(sessionId);
    clearCart(sessionId);
    return null;
  }
  return session;
}

function createSession() {
  const sessionId = 'demo_' + crypto.randomBytes(12).toString('hex');
  const session = {
    id: sessionId,
    history: [],
    turns: 0,
    createdAt: Date.now(),
  };
  demoConversations.set(sessionId, session);
  return session;
}

// Cleanup expired sessions periodically
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of demoConversations.entries()) {
    if (now - session.createdAt > SESSION_TTL_MS) {
      demoConversations.delete(id);
      clearCart(id);
    }
  }
}, 5 * 60 * 1000);

/**
 * Generate audio via OpenAI TTS. Returns { audioUrl } or { audioUrl: null }.
 * Falls back to browser TTS on the client if this fails.
 */
async function generateAudioResponse(text) {
  if (!openaiTts.isConfigured()) return { audioUrl: null };
  try {
    const token = await openaiTts.generateAndStoreAudio(text);
    if (!token) return { audioUrl: null };
    return { audioUrl: `/api/demo/audio/${token}` };
  } catch (err) {
    console.error('[Demo] OpenAI TTS error:', err.message);
    return { audioUrl: null };
  }
}

// ─── POST /api/demo/start ─── Start a new demo session, return greeting + audio
router.post('/start', async (req, res) => {
  try {
    const session = createSession();
    const greeting = 'Welcome to our restaurant! I am an AI assistant. Tell me what you would like to order.';
    session.history.push({ role: 'assistant', content: greeting });

    const audio = await generateAudioResponse(greeting);

    res.json({
      sessionId: session.id,
      reply: greeting,
      audioUrl: audio.audioUrl,
      cartSummary: null,
    });
  } catch (error) {
    console.error('[Demo] Error starting session:', error);
    res.status(500).json({ error: 'Failed to start demo session' });
  }
});

// ─── POST /api/demo/chat ─── Process user text, return AI reply + audio
router.post('/chat', async (req, res) => {
  const { sessionId, text } = req.body;

  if (!sessionId || !text) {
    return res.status(400).json({ error: 'sessionId and text are required' });
  }

  const session = getSession(sessionId);
  if (!session) {
    return res.status(404).json({ error: 'Session expired or not found. Please start a new session.' });
  }

  if (session.turns >= MAX_TURNS) {
    return res.status(429).json({ error: 'Demo session turn limit reached. Please start a new session.' });
  }

  session.turns++;
  const speechResult = text.trim();
  const conversationHistory = session.history;

  conversationHistory.push({ role: 'user', content: speechResult });

  try {
    // Detect intent
    const userIntent = await detectIntent(speechResult, conversationHistory);
    console.log(`[Demo] Intent: ${userIntent} | Text: "${speechResult}"`);

    conversationHistory[conversationHistory.length - 1].intent = userIntent;

    const cart = getCart(sessionId);
    const cartItems = getCartItemsForOrder(sessionId);
    let reply = '';

    // ── STATE MACHINE (mirrors voice.js logic) ──

    if (userIntent === 'order_item') {
      reply = await handleOrderItem(sessionId, speechResult, conversationHistory, cart);
    } else if (userIntent === 'general_question' && cart.status === CartStatus.ADDING_ITEMS) {
      reply = await handleDoneAdding(sessionId, conversationHistory);
    } else if (userIntent === 'provide_info' && cart.status === CartStatus.COLLECTING_INFO) {
      reply = await handleProvideInfo(sessionId, speechResult, conversationHistory);
    } else if (userIntent === 'confirm_order') {
      reply = await handleConfirmOrder(sessionId, speechResult, conversationHistory, cart, cartItems);
    } else if (userIntent === 'category_inquiry') {
      reply = await handleCategoryInquiry(speechResult, conversationHistory);
    } else if (userIntent === 'menu_inquiry') {
      reply = await handleMenuInquiry(conversationHistory);
    } else if (userIntent === 'item_inquiry') {
      reply = await handleItemInquiry(speechResult, conversationHistory);
    } else {
      // Fallback to full AI
      reply = await handleCustomerQuery(speechResult, conversationHistory);
      conversationHistory.push({ role: 'assistant', content: reply, intent: userIntent });
    }

    const audio = await generateAudioResponse(reply);
    const summary = getCartSummary(sessionId);

    res.json({
      sessionId,
      reply,
      audioUrl: audio.audioUrl,
      intent: userIntent,
      cartSummary: summary,
    });
  } catch (error) {
    console.error('[Demo] Chat error:', error);
    const errReply = 'I apologize, but I encountered an error. Please try again.';
    conversationHistory.push({ role: 'assistant', content: errReply });
    res.status(500).json({ sessionId, reply: errReply, audioUrl: null, cartSummary: null });
  }
});

// ─── POST /api/demo/end ─── End a demo session
router.post('/end', (req, res) => {
  const { sessionId } = req.body;
  if (sessionId) {
    demoConversations.delete(sessionId);
    clearCart(sessionId);
  }
  res.json({ ok: true });
});

// ─── Serve generated audio ───
router.get('/audio/:token', (req, res) => {
  const buffer = openaiTts.getAudioBuffer(req.params.token);
  if (!buffer) {
    res.status(404).send('Audio not found or expired');
    return;
  }
  res.set({ 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=300' });
  res.send(buffer);
});

// ─── Serve demo frontend ───
const path = require('path');
router.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../../public/demo.html'));
});

// ────────────────────────────────────────────────────────────
//   INTENT HANDLER HELPERS (same logic as voice.js, no TwiML)
// ────────────────────────────────────────────────────────────

async function handleOrderItem(sessionId, speechResult, history, cart) {
  const isCorrection = /^(no|not|wrong|that's not|that is not|i said|i meant|just)\s+/i.test(speechResult) ||
                       /\b(not|wrong|incorrect|no)\s+[^,]+,\s*(i\s+said|i\s+meant|just)\s+/i.test(speechResult);

  if (isCorrection && cart.items.length > 0) {
    removeLastItemFromCart(sessionId);
  }

  const qtyMatch = speechResult.match(/\b(one|1|two|2|three|3|four|4|five|5|six|6|seven|7|eight|8|nine|9|ten|10|\d+)\b/i);
  const wordToNumber = { 'one':1,'1':1,'two':2,'2':2,'three':3,'3':3,'four':4,'4':4,'five':5,'5':5,'six':6,'6':6,'seven':7,'7':7,'eight':8,'8':8,'nine':9,'9':9,'ten':10,'10':10 };
  let quantity = 1;
  if (qtyMatch) {
    const q = qtyMatch[1].toLowerCase();
    quantity = wordToNumber[q] || parseInt(q) || 1;
  }

  let itemText = speechResult
    .replace(/\b(no|not|wrong|that's not|that is not|i said|i meant|just)\s+/gi, '')
    .replace(/\b(yes|yeah|yep|sure|okay|ok|please|can you|could you|will you|i want|i'd like|i would like|i need|i'll have|give me|get me|order|add|put)\s+/gi, '')
    .replace(/\b(one|1|two|2|three|3|four|4|five|5|six|6|seven|7|eight|8|nine|9|ten|10|\d+)\b/gi, '')
    .replace(/^[^a-z]*/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  const lookupResult = await lookupMenuItem(itemText, quantity);

  if (lookupResult.success && lookupResult.action === 'auto_match') {
    addItemToCart(sessionId, {
      raw_text: itemText,
      normalized_text: lookupResult.normalized_text,
      menu_id: lookupResult.menu_id,
      menu_name: lookupResult.menu_name,
      price: lookupResult.price,
      quantity,
      match_confidence: lookupResult.match_confidence
    });
    updateCartStatus(sessionId, CartStatus.ADDING_ITEMS);
    const reply = `Got it, ${quantity} ${lookupResult.menu_name}. Anything else?`;
    history.push({ role: 'assistant', content: reply, intent: 'order_item_added' });
    return reply;
  } else if (lookupResult.action === 'ask_clarification') {
    const options = lookupResult.candidates.slice(0, 2).map(c => c.menu_name).join(' or ');
    const reply = `Did you mean ${options}?`;
    history.push({ role: 'assistant', content: reply, intent: 'clarification_needed' });
    return reply;
  } else {
    const topItems = lookupResult.candidates && lookupResult.candidates.length > 0
      ? lookupResult.candidates.slice(0, 3).map(c => c.menu_name).join(', ')
      : 'some items from our menu';
    const reply = `I couldn't find "${itemText}" on our menu. Did you mean ${topItems}? Or would you like to hear our menu?`;
    history.push({ role: 'assistant', content: reply, intent: 'item_not_found' });
    return reply;
  }
}

async function handleDoneAdding(sessionId, history) {
  const summary = getCartSummary(sessionId);
  if (summary && summary.items.length > 0) {
    updateCartStatus(sessionId, CartStatus.COLLECTING_INFO);
    const reply = 'Great! Before I confirm your order, may I have your name, please?';
    history.push({ role: 'assistant', content: reply, intent: 'asking_name' });
    return reply;
  }
  const reply = 'What would you like to order?';
  history.push({ role: 'assistant', content: reply });
  return reply;
}

async function handleProvideInfo(sessionId, speechResult, history) {
  const customerInfo = getCustomerInfo(sessionId);
  const extracted = await extractCustomerInfo(speechResult);

  if (extracted.name) setCustomerInfo(sessionId, extracted.name, customerInfo.phone);
  if (extracted.phone) setCustomerInfo(sessionId, customerInfo.name, extracted.phone);

  const updated = getCustomerInfo(sessionId);

  if (!updated.name) {
    const reply = "I didn't catch your name. Could you please tell me your name?";
    history.push({ role: 'assistant', content: reply, intent: 'asking_name' });
    return reply;
  }
  if (!updated.phone) {
    const reply = `Thank you, ${updated.name}. What's your phone number?`;
    history.push({ role: 'assistant', content: reply, intent: 'asking_phone' });
    return reply;
  }

  const summary = getCartSummary(sessionId);
  updateCartStatus(sessionId, CartStatus.CONFIRMATION);
  const reply = `Perfect! So your order is: ${summary.items_text}. Is that correct?`;
  history.push({ role: 'assistant', content: reply, intent: 'order_summary' });
  return reply;
}

async function handleConfirmOrder(sessionId, speechResult, history, cart, cartItems) {
  if (!cartItems || cartItems.length === 0) {
    const lastMsg = history.filter(m => m.role === 'assistant').pop();
    if (lastMsg && lastMsg.content && lastMsg.content.toLowerCase().includes('would you like to order') && lastMsg.item_name) {
      addItemToCart(sessionId, {
        raw_text: lastMsg.item_name,
        normalized_text: lastMsg.item_name,
        menu_id: lastMsg.item_id,
        menu_name: lastMsg.item_name,
        price: lastMsg.item_price,
        quantity: 1,
        match_confidence: 1.0
      });
      updateCartStatus(sessionId, CartStatus.ADDING_ITEMS);
      const reply = `Got it, ${lastMsg.item_name}. Anything else?`;
      history.push({ role: 'assistant', content: reply, intent: 'order_item_added' });
      return reply;
    }
    const reply = "I don't see any items in your order. What would you like to order?";
    history.push({ role: 'assistant', content: reply, intent: 'empty_cart' });
    return reply;
  }

  if (cart.status === CartStatus.CONFIRMATION) {
    // Validate items and create order
    updateCartStatus(sessionId, CartStatus.PLACING_ORDER);

    const validationResults = [];
    for (const item of cartItems) {
      const v = await validateMenuItemById(item.menu_item_id);
      validationResults.push({ item, validation: v });
    }
    const invalidItems = validationResults.filter(r => !r.validation.valid);

    if (invalidItems.length > 0) {
      const names = invalidItems.map(r => r.item.menu_name).join(', ');
      updateCartStatus(sessionId, CartStatus.ADDING_ITEMS);
      const reply = `I'm sorry, ${names} is no longer available. Would you like to replace it with something else?`;
      history.push({ role: 'assistant', content: reply, intent: 'item_unavailable' });
      return reply;
    }

    const totalAmount = cartItems.reduce((sum, item) => sum + (parseFloat(item.price) * item.quantity), 0);
    const customerInfo = getCustomerInfo(sessionId);

    const orderItems = cartItems.map(item => ({
      name: item.menu_name,
      quantity: item.quantity,
      price: item.price,
    }));

    // Create order in DB
    const orderId = 'ORD-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + Math.floor(Math.random() * 10000).toString().padStart(4, '0');

    const { data: order, error: orderError } = await supabase
      .from('orders')
      .insert({
        order_id: orderId,
        customer_name: customerInfo.name || 'Demo User',
        customer_phone: customerInfo.phone || 'N/A',
        items: orderItems,
        total_amount: totalAmount,
        status: 'pending',
      })
      .select()
      .single();

    if (orderError) {
      console.error('[Demo] Order creation error:', orderError);
      const reply = 'I apologize, but there was an error processing your order. Please try again.';
      history.push({ role: 'assistant', content: reply });
      return reply;
    }

    // Insert order items
    const orderItemsData = cartItems.map(item => ({
      order_id: order.id,
      menu_item_id: item.menu_item_id,
      quantity: item.quantity,
      price: item.price,
    }));
    await supabase.from('order_items').insert(orderItemsData);

    const orderIdSpoken = orderId.split('').join(' ');
    const reply = `Great! Your order has been confirmed. Your order ID is ${orderIdSpoken}. The total amount is ${totalAmount.toFixed(2)} dollars. Thank you for your order!`;
    history.push({ role: 'assistant', content: reply, intent: 'order_placed', order_id: orderId });

    clearCart(sessionId);
    return reply;
  }

  // Not in confirmation yet — collect info first
  const customerInfo = getCustomerInfo(sessionId);
  if (!isCustomerInfoComplete(sessionId)) {
    updateCartStatus(sessionId, CartStatus.COLLECTING_INFO);
    if (!customerInfo.name) {
      const reply = 'Great! Before I confirm your order, may I have your name, please?';
      history.push({ role: 'assistant', content: reply, intent: 'asking_name' });
      return reply;
    }
    const reply = `Thank you, ${customerInfo.name}. What's your phone number?`;
    history.push({ role: 'assistant', content: reply, intent: 'asking_phone' });
    return reply;
  }

  const summary = getCartSummary(sessionId);
  updateCartStatus(sessionId, CartStatus.CONFIRMATION);
  const reply = `Perfect! So your order is: ${summary.items_text}. Is that correct?`;
  history.push({ role: 'assistant', content: reply, intent: 'order_summary' });
  return reply;
}

async function handleCategoryInquiry(speechResult, history) {
  const categoryMatch = speechResult.match(/(?:what|show|tell|have).*(?:in|for|under).*(beverages?|drinks?|soft drinks?|lunch|dinner|appetizers?|desserts?|main course|bread|sides?|burgers?|pizza)/i);

  if (categoryMatch) {
    const categoryName = categoryMatch[1];
    const categoryMap = {
      'beverages': 'Beverage', 'drinks': 'Beverage', 'soft drinks': 'Beverage',
      'lunch': 'Main Course', 'dinner': 'Main Course',
      'appetizers': 'Appetizer', 'desserts': 'Dessert',
      'main course': 'Main Course', 'bread': 'Bread',
      'sides': 'Appetizer', 'burgers': 'Main Course', 'pizza': 'Main Course'
    };
    const actual = categoryMap[categoryName.toLowerCase()] || categoryName;
    const items = await getMenuItemsByCategory(actual);
    const itemsText = formatMenuByCategoryForAI(items);
    const reply = `In ${actual}, we have... ${itemsText}. Would you like to order any of these?`;
    history.push({ role: 'assistant', content: reply, intent: 'category_inquiry' });
    return reply;
  }

  const reply = await handleCustomerQuery(speechResult, history);
  history.push({ role: 'assistant', content: reply });
  return reply;
}

async function handleMenuInquiry(history) {
  const menuItems = await getMenuContext();
  const categories = [...new Set(menuItems.map(item => item.category))];
  const categoriesText = formatCategoriesForAI(categories);
  const reply = `We have ${categoriesText}. Which category would you like to see?`;
  history.push({ role: 'assistant', content: reply, intent: 'menu_inquiry' });
  return reply;
}

async function handleItemInquiry(speechResult, history) {
  const itemText = speechResult
    .replace(/\b(do you have|do you serve|is|are|what|tell me about|tell me|details about|information about|what's|what is|what are)\b/gi, '')
    .replace(/\b(available|on the menu|in your menu|you have|you serve)\b/gi, '')
    .trim()
    .replace(/[?.,!]/g, '')
    .trim();

  const lookupResult = await lookupMenuItem(itemText, 1);

  if (lookupResult.success && lookupResult.action === 'auto_match') {
    const reply = `Yes, we have ${lookupResult.menu_name}. It's $${lookupResult.price}. Would you like to order it?`;
    history.push({
      role: 'assistant', content: reply, intent: 'item_inquiry',
      item_name: lookupResult.menu_name, item_id: lookupResult.menu_id, item_price: lookupResult.price
    });
    return reply;
  } else if (lookupResult.action === 'ask_clarification') {
    const options = lookupResult.candidates.slice(0, 2).map(c => c.menu_name).join(' or ');
    const reply = `Did you mean ${options}?`;
    history.push({ role: 'assistant', content: reply, intent: 'item_inquiry' });
    return reply;
  }

  const topItems = lookupResult.candidates && lookupResult.candidates.length > 0
    ? lookupResult.candidates.slice(0, 3).map(c => c.menu_name).join(', ')
    : 'some items from our menu';
  const reply = `I don't see "${itemText}" on our menu. Did you mean ${topItems}? Or would you like to hear our menu?`;
  history.push({ role: 'assistant', content: reply, intent: 'item_inquiry' });
  return reply;
}

module.exports = router;
