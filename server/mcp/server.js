/**
 * MCP (Model Context Protocol) server for restaurant ordering.
 *
 * Exposes the restaurant's menu, cart, and ordering flow as MCP tools so that
 * any MCP-capable client (Claude Desktop, Claude.ai, Claude Code, etc.) can
 * place orders conversationally.
 *
 * Mounted from server/index.js at POST /mcp via Streamable HTTP transport.
 *
 * The MCP SDK ships as ESM, so we load it via dynamic import() from this CJS
 * project. Tools reuse the same cartState / menuLookup / Supabase code paths
 * used by the voice and web demos, so the dashboard sees identical orders.
 */

const crypto = require('crypto');
const { z } = require('zod');

const supabase = require('../config/supabase');
const { getMenuItems, lookupMenuItem, validateMenuItemById } = require('../services/menuLookup');
const {
  getCart,
  addItemToCart,
  removeLastItemFromCart,
  getCartSummary,
  clearCart,
  getCartItemsForOrder,
  setCustomerInfo,
  getCustomerInfo,
} = require('../services/cartState');

function newSessionId() {
  return 'mcp_' + crypto.randomBytes(8).toString('hex');
}

function jsonContent(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function errorContent(message, extra) {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ error: message, ...(extra || {}) }, null, 2),
      },
    ],
  };
}

async function createMcpServer() {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');

  const server = new McpServer(
    {
      name: 'continuumcall-restaurant',
      version: '1.0.0',
    },
    {
      capabilities: { tools: {} },
      instructions:
        'You are connected to a Continuumcall restaurant ordering agent. ' +
        'Begin by calling `start_order` to get a session_id. Browse the menu with ' +
        '`list_menu` (optionally filtered by category) or `search_menu`. Add items ' +
        'with `add_to_cart` (fuzzy name match supported). Confirm with `view_cart`, ' +
        'then finalize with `place_order` (requires customer_name).',
    }
  );

  // ---------- start_order ----------
  server.tool(
    'start_order',
    'Start a new ordering session. Always call this first — it returns a session_id ' +
      'that you must pass to add_to_cart, view_cart, place_order, etc.',
    {},
    async () => {
      const sessionId = newSessionId();
      getCart(sessionId); // initialize in-memory cart
      return jsonContent({
        session_id: sessionId,
        message:
          'Session ready. Use this session_id for all cart and order tools in this conversation.',
      });
    }
  );

  // ---------- list_menu ----------
  server.tool(
    'list_menu',
    'List menu items, optionally filtered by category (e.g. "Main Course", "Bread", ' +
      '"Drinks", "Dessert", "Rice", "Starter"). Returns name, price, category, and a short description.',
    {
      category: z
        .string()
        .optional()
        .describe('Optional category name to filter by. Case-insensitive.'),
    },
    async ({ category }) => {
      const items = await getMenuItems();
      const filtered = category
        ? items.filter((i) => (i.category || '').toLowerCase() === category.toLowerCase())
        : items;
      const categories = Array.from(new Set(items.map((i) => i.category).filter(Boolean))).sort();
      return jsonContent({
        categories,
        items: filtered.map((i) => ({
          name: i.name,
          price: i.price,
          category: i.category,
          description: i.description || null,
        })),
        count: filtered.length,
      });
    }
  );

  // ---------- search_menu ----------
  server.tool(
    'search_menu',
    'Fuzzy-search the menu by item name. Handles typos and aliases (e.g. "coke" → cola, ' +
      '"mac n cheese" → "Mac and Cheese"). Returns top candidates with confidence scores; ' +
      'use the top match\'s name when calling add_to_cart.',
    {
      query: z.string().min(1).describe('What the customer asked for, in their words.'),
    },
    async ({ query }) => {
      const result = await lookupMenuItem(query);
      return jsonContent({
        query,
        best_match: result.success
          ? { name: result.menu_name, price: result.price, confidence: result.match_confidence }
          : null,
        candidates: (result.candidates || []).map((c) => ({
          name: c.menu_name,
          price: c.price,
          category: c.category,
          confidence: Number(c.confidence.toFixed(2)),
        })),
        action: result.action,
      });
    }
  );

  // ---------- add_to_cart ----------
  server.tool(
    'add_to_cart',
    'Add an item to the cart. The item_name is fuzzy-matched against the menu — typos and ' +
      'partial names are OK. If the match is ambiguous (multiple candidates with similar ' +
      'confidence), the tool returns the candidates instead of adding; ask the customer to clarify.',
    {
      session_id: z.string().describe('Session ID returned by start_order.'),
      item_name: z.string().min(1).describe('Item name the customer asked for.'),
      quantity: z.number().int().positive().default(1).describe('How many to add. Default 1.'),
      notes: z
        .string()
        .optional()
        .describe('Optional special instructions (e.g. "no onions").'),
    },
    async ({ session_id, item_name, quantity, notes }) => {
      const lookup = await lookupMenuItem(item_name, quantity);

      if (!lookup.success && lookup.action === 'ask_clarification') {
        return jsonContent({
          status: 'needs_clarification',
          message: `Multiple menu items match "${item_name}". Ask the customer which one.`,
          candidates: lookup.candidates.map((c) => ({
            name: c.menu_name,
            price: c.price,
            confidence: Number(c.confidence.toFixed(2)),
          })),
        });
      }

      if (!lookup.success) {
        return errorContent(`No menu item matches "${item_name}".`, {
          suggestions: (lookup.candidates || []).slice(0, 5).map((c) => c.menu_name),
        });
      }

      addItemToCart(session_id, {
        raw_text: item_name,
        normalized_text: lookup.normalized_text,
        menu_id: lookup.menu_id,
        menu_name: lookup.menu_name,
        price: lookup.price,
        quantity,
        match_confidence: lookup.match_confidence,
      });

      // Persist notes on the most-recently-added line item.
      if (notes) {
        const cart = getCart(session_id);
        const last = cart.items[cart.items.length - 1];
        if (last) last.special_instructions = notes;
      }

      const summary = getCartSummary(session_id);
      return jsonContent({
        status: 'added',
        added: { name: lookup.menu_name, quantity, price: lookup.price, notes: notes || null },
        cart: summary,
      });
    }
  );

  // ---------- view_cart ----------
  server.tool(
    'view_cart',
    'Show the current cart for this session: items, quantities, prices, and total.',
    {
      session_id: z.string().describe('Session ID returned by start_order.'),
    },
    async ({ session_id }) => {
      const summary = getCartSummary(session_id);
      const customer = getCustomerInfo(session_id);
      if (!summary) {
        return jsonContent({
          status: 'empty',
          message: 'Cart is empty. Add items with add_to_cart.',
          customer,
        });
      }
      return jsonContent({ status: 'ok', cart: summary, customer });
    }
  );

  // ---------- remove_last_item ----------
  server.tool(
    'remove_last_item',
    'Undo the most recent add_to_cart for this session. Use when the customer says ' +
      '"never mind, remove the last one".',
    {
      session_id: z.string().describe('Session ID returned by start_order.'),
    },
    async ({ session_id }) => {
      const removed = removeLastItemFromCart(session_id);
      if (!removed) return jsonContent({ status: 'noop', message: 'Cart is already empty.' });
      return jsonContent({
        status: 'removed',
        removed: { name: removed.menu_name, quantity: removed.quantity },
        cart: getCartSummary(session_id),
      });
    }
  );

  // ---------- clear_cart ----------
  server.tool(
    'clear_cart',
    'Empty the cart for this session and start fresh.',
    {
      session_id: z.string().describe('Session ID returned by start_order.'),
    },
    async ({ session_id }) => {
      clearCart(session_id);
      getCart(session_id); // re-init
      return jsonContent({ status: 'cleared' });
    }
  );

  // ---------- place_order ----------
  server.tool(
    'place_order',
    'Finalize the cart as a real order. Requires customer_name. Returns the order_id. ' +
      'Demo only — the restaurant will not actually prepare food.',
    {
      session_id: z.string().describe('Session ID returned by start_order.'),
      customer_name: z.string().min(1).describe('Customer name to attach to the order.'),
      customer_phone: z
        .string()
        .optional()
        .describe('Optional phone number. Pass "N/A" or omit if the customer prefers not to share.'),
    },
    async ({ session_id, customer_name, customer_phone }) => {
      const cartItems = getCartItemsForOrder(session_id);
      if (cartItems.length === 0) {
        return errorContent('Cart is empty — nothing to place.');
      }

      // Validate every line item is still on the menu and available.
      for (const item of cartItems) {
        const v = await validateMenuItemById(item.menu_item_id);
        if (!v.valid) {
          return errorContent(
            `Item "${item.menu_name}" is no longer available. Remove it before placing the order.`
          );
        }
      }

      setCustomerInfo(session_id, customer_name, customer_phone || null);

      const totalAmount = cartItems.reduce(
        (sum, item) => sum + parseFloat(item.price) * item.quantity,
        0
      );

      const orderId =
        'MCP-' +
        new Date().toISOString().slice(0, 10).replace(/-/g, '') +
        '-' +
        Math.floor(Math.random() * 10000).toString().padStart(4, '0');

      const itemsJsonb = cartItems.map((item) => ({
        name: item.menu_name,
        quantity: item.quantity,
        price: item.price,
      }));

      const { data: order, error: orderError } = await supabase
        .from('orders')
        .insert({
          order_id: orderId,
          customer_name,
          customer_phone: customer_phone || 'N/A',
          items: itemsJsonb,
          total_amount: totalAmount,
          status: 'pending',
        })
        .select()
        .single();

      if (orderError) {
        console.error('[MCP] Order insert failed:', orderError);
        return errorContent('Could not save the order to the database.', {
          db_error: orderError.message,
        });
      }

      // Persist line items so the dashboard can render them.
      const cart = getCart(session_id);
      const orderItemsData = cartItems.map((item, idx) => ({
        order_id: order.id,
        menu_item_id: item.menu_item_id,
        quantity: item.quantity,
        price: item.price,
        special_instructions: cart.items[idx]?.special_instructions || null,
      }));
      const { error: itemsError } = await supabase.from('order_items').insert(orderItemsData);
      if (itemsError) {
        console.error('[MCP] order_items insert failed:', itemsError);
      }

      clearCart(session_id);

      return jsonContent({
        status: 'placed',
        order_id: orderId,
        total: totalAmount.toFixed(2),
        items: itemsJsonb,
        customer_name,
        message: `Order ${orderId} confirmed. Demo only — no food is being prepared.`,
      });
    }
  );

  // ---------- get_order_status ----------
  server.tool(
    'get_order_status',
    'Look up a previously placed order by its order_id (e.g. MCP-20260523-1234).',
    {
      order_id: z.string().describe('The order_id returned by place_order.'),
    },
    async ({ order_id }) => {
      const { data, error } = await supabase
        .from('orders')
        .select('order_id, customer_name, status, total_amount, items, created_at')
        .eq('order_id', order_id)
        .maybeSingle();
      if (error) return errorContent(error.message);
      if (!data) return errorContent(`No order found with id ${order_id}.`);
      return jsonContent({ order: data });
    }
  );

  return server;
}

module.exports = { createMcpServer };
