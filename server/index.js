const express = require('express');
const cors = require('cors');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Routes
const menuRoutes = require('./routes/menu');
const orderRoutes = require('./routes/orders');
const voiceRoutes = require('./routes/voice');
const conversationRoutes = require('./routes/conversations');
const demoRoutes = require('./routes/demo');

app.use('/api/menu', menuRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/voice', voiceRoutes);
app.use('/api/conversations', conversationRoutes);
app.use('/api/demo', demoRoutes);

// MCP (Model Context Protocol) endpoint — exposes restaurant ordering as tools
// for Claude Desktop, Claude.ai, Claude Code, and any other MCP-capable client.
// Streamable HTTP transport in stateless mode (one server per request) keeps
// this compatible with Vercel serverless functions.
const { createMcpServer } = require('./mcp/server');

async function handleMcpRequest(req, res) {
  let server;
  let transport;
  try {
    const { StreamableHTTPServerTransport } = await import(
      '@modelcontextprotocol/sdk/server/streamableHttp.js'
    );
    server = await createMcpServer();
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless: each request is independent
      enableJsonResponse: true,
    });
    res.on('close', () => {
      try { transport.close(); } catch (_) {}
      try { server.close(); } catch (_) {}
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.method === 'POST' ? req.body : undefined);
  } catch (err) {
    console.error('[MCP] handler error:', err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal MCP server error' },
        id: null,
      });
    }
  }
}

app.post('/mcp', handleMcpRequest);
app.get('/mcp', handleMcpRequest);
app.delete('/mcp', handleMcpRequest);

// Serve static files (demo frontend)
const path = require('path');
app.use('/public', express.static(path.join(__dirname, '../public')));

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', message: 'Restaurant AI Agent API is running' });
});

// Root endpoint
app.get('/', (req, res) => {
  res.json({
    message: 'Restaurant AI Agent API',
    endpoints: {
      menu: '/api/menu',
      orders: '/api/orders',
      voice: '/api/voice',
      conversations: '/api/conversations',
      demo: '/api/demo',
      mcp: '/mcp'
    }
  });
});

// Export for Vercel serverless
module.exports = app;

// Only listen if not in Vercel environment
if (process.env.VERCEL !== '1' && !process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
    console.log(`📱 Health check: http://localhost:${PORT}/health`);
  });
}
