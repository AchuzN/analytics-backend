const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const Anthropic = require('@anthropic-ai/sdk');
const { createClient } = require('@supabase/supabase-js');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// Initialize clients
const anthropic = new Anthropic({
  apiKey: process.env.CLAUDE_API_KEY,
});

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

app.use(cors());
app.use(express.json());

console.log('Using Claude model: claude-sonnet-4-20250514');

// SQL validation function
function validateSQL(sql) {
  const upperSQL = sql.toUpperCase().trim();
  
  // Remove trailing semicolon for Supabase RPC
  sql = sql.replace(/;$/, '');
  
  // Must start with SELECT
  if (!upperSQL.startsWith('SELECT')) {
    return { valid: false, error: 'Only SELECT queries are allowed' };
  }
  
  // Block dangerous keywords
  const blockedKeywords = ['DELETE', 'UPDATE', 'INSERT', 'DROP', 'ALTER', 'TRUNCATE', 'EXEC'];
  for (const keyword of blockedKeywords) {
    if (upperSQL.includes(keyword)) {
      return { valid: false, error: `${keyword} statements are not allowed` };
    }
  }
  
  // Add LIMIT if not present
  if (!upperSQL.includes('LIMIT')) {
    sql += ' LIMIT 500';
  }
  
  return { valid: true, sql };
}

// Generate SQL using Claude
async function generateSQL(userQuestion) {
  try {
    const message = await anthropic.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 1000,
      system: `You are a PostgreSQL analytics SQL generator.
Rules:
Generate ONLY safe SELECT queries.
Use table: twoyr_data.
voucher_date is DATE type.
Always format dates as 'YYYY-MM-DD'.
Use SUM(amount) for revenue.
Use SUM(quantity) for volume.
Return only SQL.
No markdown.
No explanation.`,
      messages: [
        {
          role: 'user',
          content: userQuestion
        }
      ]
    });
    
    return message.content[0].text.trim();
  } catch (error) {
    console.error('Error generating SQL:', error);
    throw error;
  }
}

// Explain results using Claude
async function explainResults(userQuestion, dbResult) {
  try {
    const message = await anthropic.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 1000,
      system: `Explain clearly in simple business language.
Use only the numbers provided.
Do not invent values.`,
      messages: [
        {
          role: 'user',
          content: `User Question: ${userQuestion}\nDatabase Result: ${JSON.stringify(dbResult)}`
        }
      ]
    });
    
    return message.content[0].text.trim();
  } catch (error) {
    console.error('Error explaining results:', error);
    throw error;
  }
}

// API Routes

// Chat endpoint with 2-step SQL flow
app.post('/api/chat', async (req, res) => {
  try {
    const { message } = req.body;
    
    if (!message) {
      return res.status(400).json({ error: 'Message is required' });
    }
    
    console.log('User question:', message);
    
    // Step 1: Generate SQL
    const generatedSQL = await generateSQL(message);
    console.log('Generated SQL:', generatedSQL);
    
    // Step 2: Validate SQL
    const validation = validateSQL(generatedSQL);
    if (!validation.valid) {
      return res.status(400).json({ error: validation.error });
    }
    
    // Step 3: Execute SQL
    const { data, error } = await supabase.rpc('run_dynamic_query', {
      query: validation.sql
    });
    
    if (error) {
      console.error('Database error:', error);
      return res.status(500).json({ error: 'Database query failed' });
    }
    
    console.log('Database Result:', data);
    
    // Step 4: Explain results
    const explanation = await explainResults(message, data);
    
    res.json({
      sql: validation.sql,
      data: data,
      explanation: explanation
    });
    
  } catch (error) {
    console.error('Chat endpoint error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Analytics endpoint for structured queries
app.get('/api/analytics', async (req, res) => {
  try {
    const { type, startDate, endDate } = req.query;
    
    let query = 'SELECT ';
    let sql = '';
    
    switch (type) {
      case 'revenue':
        sql = `SELECT SUM(amount) as total_revenue FROM twoyr_data`;
        if (startDate && endDate) {
          sql += ` WHERE voucher_date BETWEEN '${startDate}' AND '${endDate}'`;
        }
        break;
        
      case 'daily-sales':
        sql = `SELECT voucher_date, SUM(amount) as daily_sales FROM twoyr_data`;
        if (startDate && endDate) {
          sql += ` WHERE voucher_date BETWEEN '${startDate}' AND '${endDate}'`;
        }
        sql += ' GROUP BY voucher_date ORDER BY voucher_date';
        break;
        
      case 'top-products':
        sql = `SELECT 
          stock_item,
          SUM(amount) AS revenue,
          SUM(quantity * rate) * 0.7 AS estimated_cost,
          SUM(amount) - (SUM(quantity * rate) * 0.7) AS profit
        FROM twoyr_data
        GROUP BY stock_item
        ORDER BY profit DESC
        LIMIT 5`;
        break;
        
      case 'top-customers':
        sql = `SELECT 
          party_name,
          SUM(amount) AS revenue,
          SUM(quantity * rate) * 0.7 AS estimated_cost,
          SUM(amount) - (SUM(quantity * rate) * 0.7) AS profit
        FROM twoyr_data
        GROUP BY party_name
        ORDER BY profit DESC
        LIMIT 5`;
        break;
        
      default:
        return res.status(400).json({ error: 'Invalid analytics type' });
    }
    
    const { data, error } = await supabase.rpc('run_dynamic_query', { query: sql });
    
    if (error) {
      return res.status(500).json({ error: 'Database query failed' });
    }
    
    res.json({ data });
    
  } catch (error) {
    console.error('Analytics endpoint error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Dead stock items endpoint
app.get('/api/dead-stock-items', async (req, res) => {
  try {
    const query = `
      SELECT 
        stock_item,
        COUNT(*) AS dead_stock_count,
        SUM(amount) AS total_amount
      FROM twoyr_data
      WHERE voucher_date < CURRENT_DATE - INTERVAL '90 days'
      GROUP BY stock_item
      ORDER BY dead_stock_count DESC
      LIMIT 5`;
    
    const { data, error } = await supabase.rpc('run_dynamic_query', { query });
    
    if (error) {
      return res.status(500).json({ error: 'Database query failed' });
    }
    
    res.json({ data });
    
  } catch (error) {
    console.error('Dead stock items endpoint error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Debt items endpoint
app.get('/api/debt-items', async (req, res) => {
  try {
    const query = `
      SELECT 
        stock_item,
        COUNT(*) AS dead_stock_count,
        SUM(amount) AS total_amount
      FROM twoyr_data
      WHERE stock_item NOT IN (
        SELECT DISTINCT stock_item 
        FROM twoyr_data 
        WHERE voucher_date >= CURRENT_DATE - INTERVAL '90 days'
      )
      GROUP BY stock_item
      ORDER BY dead_stock_count DESC
      LIMIT 5`;
    
    const { data, error } = await supabase.rpc('run_dynamic_query', { query });
    
    if (error) {
      return res.status(500).json({ error: 'Database query failed' });
    }
    
    res.json({ data });
    
  } catch (error) {
    console.error('Debt items endpoint error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Product trends endpoint
app.get('/api/product-trends', async (req, res) => {
  try {
    const query = `
      SELECT 
        DATE_TRUNC('month', voucher_date) AS month,
        stock_item,
        SUM(quantity) AS total_quantity,
        SUM(amount) AS total_sales
      FROM twoyr_data
      GROUP BY month, stock_item
      ORDER BY month
    `;
    
    const { data, error } = await supabase.rpc('run_dynamic_query', { query });
    
    if (error) {
      return res.status(500).json({ error: 'Database query failed' });
    }
    
    res.json({ data });
    
  } catch (error) {
    console.error('Product trends endpoint error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Customer analysis endpoint
app.get('/api/customer-analysis', async (req, res) => {
  try {
    const query = `
      SELECT 
        party_name,
        COUNT(*) AS purchase_frequency,
        SUM(amount) AS total_spent,
        AVG(amount) AS avg_transaction
      FROM twoyr_data
      GROUP BY party_name
      ORDER BY total_spent DESC
    `;
    
    const { data, error } = await supabase.rpc('run_dynamic_query', { query });
    
    if (error) {
      return res.status(500).json({ error: 'Database query failed' });
    }
    
    res.json({ data });
    
  } catch (error) {
    console.error('Customer analysis endpoint error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
