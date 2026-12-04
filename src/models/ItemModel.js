const { query, queryOne, run } = require('../config/database');

// ── private helpers ────────────────────────────────────────────────────
// Store-internal EAN-13: '200' (internal-use range) + 9-digit item id + check digit.
// Numeric only, so scanners/keyboard layouts can't garble it, and unique per item id.
function ean13ForId(id) {
  const b12 = '200' + String(id).padStart(9, '0');
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(b12[i]) * (i % 2 === 0 ? 1 : 3);
  return b12 + ((10 - (sum % 10)) % 10);
}

async function generateSku(business_id, category_id) {
  const cat = await queryOne(
    'SELECT name FROM categories WHERE id = ? AND business_id = ?',
    [category_id, business_id]
  );
  const raw = (cat?.name || 'ITM').replace(/[^A-Za-z]/g, '').toUpperCase();
  const prefix = raw.slice(0, 3).padEnd(3, 'X');

  const row = await queryOne(
    'SELECT COUNT(*) AS cnt FROM items WHERE business_id = ? AND category_id = ?',
    [business_id, category_id]
  );
  let seq = (parseInt(row?.cnt) || 0) + 1;

  let sku, collision;
  do {
    sku = `${prefix}-${String(seq).padStart(4, '0')}`;
    collision = await queryOne(
      'SELECT id FROM items WHERE business_id = ? AND sku = ?',
      [business_id, sku]
    );
    if (collision) seq++;
  } while (collision);

  return sku;
}

const ItemModel = {
  async search(business_id, q) {
    const like = `%${q}%`;
    return query(`SELECT i.*, c.name AS category_name, c.emoji AS category_emoji, s.name AS subcategory_name
                  FROM items i
                  JOIN categories c ON c.id=i.category_id
                  LEFT JOIN subcategories s ON s.id=i.subcategory_id
                  WHERE i.business_id=? AND i.is_active=1
                    AND (i.name LIKE ? OR i.sku LIKE ? OR i.barcode LIKE ? OR i.description LIKE ? OR c.name LIKE ?)
                  ORDER BY i.popularity DESC, i.name LIMIT 30`,
      [business_id, like, like, like, like, like]);
  },
  async getAll(business_id, { category_id, subcategory_id, active_only = true, sort = 'popular' } = {}) {
    const orderMap = { popular: 'i.popularity DESC, i.name', name: 'i.name ASC', 'price-asc': 'i.price ASC', 'price-desc': 'i.price DESC', newest: 'i.created_at DESC' };
    const order = orderMap[sort] || orderMap.popular;
    let where = 'WHERE i.business_id=?';
    const params = [business_id];
    if (active_only) { where += ' AND i.is_active=1'; }
    if (category_id) { where += ' AND i.category_id=?'; params.push(category_id); }
    if (subcategory_id) { where += ' AND i.subcategory_id=?'; params.push(subcategory_id); }
    return query(`SELECT i.*, c.name AS category_name, c.emoji AS category_emoji, s.name AS subcategory_name
                  FROM items i
                  JOIN categories c ON c.id=i.category_id
                  LEFT JOIN subcategories s ON s.id=i.subcategory_id
                  ${where} ORDER BY ${order}`, params);
  },
  async getById(id, business_id) {
    return queryOne(`SELECT i.*, c.name AS category_name, c.emoji AS category_emoji
                     FROM items i JOIN categories c ON c.id=i.category_id
                     WHERE i.id=? AND i.business_id=?`, [id, business_id]);
  },
  async getBySku(sku, business_id) {
    return queryOne(`SELECT i.*, c.name AS category_name FROM items i JOIN categories c ON c.id=i.category_id
                     WHERE (i.sku=? OR i.barcode=?) AND i.business_id=? AND i.is_active=1`, [sku, sku, business_id]);
  },
  async create(business_id, data) {
    const {
      category_id, subcategory_id = null,
      name, description = null,
      /* sku intentionally ignored — always generated */ barcode = null,
      price, cost_price = null, sale_price = null, on_sale = 0,
      stock_qty = 0, low_stock_alert = 10, track_stock = 1, sold_by_half = 0,
      emoji = '🛒', tax_rate = 0, badge = null, is_popular = 0
    } = data;

    const sku = await generateSku(business_id, category_id); // ← generated here

    const result = await run(
      `INSERT INTO items
         (business_id,category_id,subcategory_id,name,description,sku,barcode,
          price,cost_price,sale_price,on_sale,stock_qty,low_stock_alert,
          track_stock,sold_by_half,emoji,tax_rate,badge,is_popular)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [business_id, category_id, subcategory_id, name, description,
        sku, barcode, price, cost_price, sale_price, on_sale,
        stock_qty, low_stock_alert, track_stock, sold_by_half, emoji, tax_rate, badge, is_popular]
    );

    result.sku = sku; // attach so controller can return it to the client

    // No barcode supplied → generate one from the new item id
    let finalBarcode = barcode && String(barcode).trim() ? String(barcode).trim() : null;
    if (!finalBarcode) {
      finalBarcode = ean13ForId(result.insertId);
      await run('UPDATE items SET barcode=? WHERE id=? AND business_id=?', [finalBarcode, result.insertId, business_id]);
    }
    result.barcode = finalBarcode;
    return result;
  },
  async update(id, business_id, data) {
    const item = await this.getById(id, business_id);
    if (!item) return null;
    const m = { ...item, ...data };
    return run(`UPDATE items SET category_id=?,subcategory_id=?,name=?,description=?,sku=?,barcode=?,price=?,cost_price=?,sale_price=?,on_sale=?,stock_qty=?,low_stock_alert=?,track_stock=?,sold_by_half=?,emoji=?,tax_rate=?,badge=?,is_popular=?,is_active=?,updated_at=NOW() WHERE id=? AND business_id=?`,
      [m.category_id, m.subcategory_id, m.name, m.description, m.sku, m.barcode, m.price, m.cost_price, m.sale_price, m.on_sale, m.stock_qty, m.low_stock_alert, m.track_stock, m.sold_by_half, m.emoji, m.tax_rate, m.badge, m.is_popular, m.is_active, id, business_id]);
  },
  async delete(id, business_id) {
    return run('UPDATE items SET is_active=0 WHERE id=? AND business_id=?', [id, business_id]);
  },
  async adjustStock(id, business_id, delta, ref = null, userId = null, type = 'adjustment') {
    await run('UPDATE items SET stock_qty=stock_qty+? WHERE id=? AND business_id=?', [delta, id, business_id]);
    await run('INSERT INTO stock_movements (business_id,item_id,type,quantity,reference,user_id) VALUES (?,?,?,?,?,?)',
      [business_id, id, type, delta, ref, userId]);
  }
};
module.exports = ItemModel;
