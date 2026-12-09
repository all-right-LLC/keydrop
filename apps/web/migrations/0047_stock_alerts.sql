-- 低庫存與待補貨事件，以及交付事件帶上金額，方便外部通知服務（例如推播）直接顯示。
-- NULL 代表不發低庫存事件；0 代表只在庫存歸零時發。
ALTER TABLE products ADD COLUMN low_stock_threshold INTEGER CHECK(low_stock_threshold IS NULL OR (low_stock_threshold>=0 AND low_stock_threshold<=1000000));

-- 去重查詢用：同一商品、同一種事件依時間查。
CREATE INDEX webhook_events_type_product ON webhook_events(type,product_id,created_at);

-- 交付事件補上實收金額、原價與幣別（和退款事件的欄位一致）。
DROP TRIGGER event_order_delivered;
CREATE TRIGGER event_order_delivered AFTER UPDATE OF status ON orders
WHEN NEW.status='fulfilled' AND OLD.status!='fulfilled' BEGIN
 INSERT INTO webhook_events(id,type,product_id,data_json,created_at)
 VALUES('delivery:'||NEW.id,'order.delivered',NEW.product_id,
 json_object('orderId',NEW.id,'codeId',NEW.code_id,'userId',NEW.user_id,'amountMinor',NEW.charged_minor,'listAmountMinor',NEW.amount_minor,'currency',NEW.currency),NEW.updated_at);
END;

-- 已付款但沒有碼可發（人工補發或補貨自動發碼）。每筆訂單只發一次；
-- 用 OR IGNORE 避免事件 ID 重複時讓訂單更新失敗。
CREATE TRIGGER event_order_awaiting_stock AFTER UPDATE OF status ON orders
WHEN NEW.status IN('manual','backorder') AND OLD.status NOT IN('manual','backorder') BEGIN
 INSERT OR IGNORE INTO webhook_events(id,type,product_id,data_json,created_at)
 VALUES('awaiting:'||NEW.id,'order.awaiting_stock',NEW.product_id,
 json_object('orderId',NEW.id,'status',NEW.status,'amountMinor',NEW.charged_minor,'listAmountMinor',NEW.amount_minor,'currency',NEW.currency),NEW.updated_at);
END;

-- 可用碼數量降到門檻或歸零時發一次。同一商品、同一數量 24 小時內不重發，
-- 避免結帳預留到期又放回時在門檻附近來回觸發。
CREATE TRIGGER event_inventory_low AFTER UPDATE OF status ON codes
WHEN OLD.status='available' AND NEW.status!='available' BEGIN
 INSERT INTO webhook_events(id,type,product_id,data_json,created_at)
 SELECT lower(hex(randomblob(16))),'inventory.low',p.id,
 json_object('available',s.available,'threshold',p.low_stock_threshold),s.now
 FROM products p,
 (SELECT (SELECT count(*) FROM codes WHERE product_id=NEW.product_id AND status='available') AS available,
  CAST(strftime('%s','now') AS INTEGER)*1000 AS now) s
 WHERE p.id=NEW.product_id AND p.low_stock_threshold IS NOT NULL
 AND (s.available=p.low_stock_threshold OR s.available=0)
 AND NOT EXISTS(SELECT 1 FROM webhook_events e WHERE e.type='inventory.low' AND e.product_id=p.id
  AND json_extract(e.data_json,'$.available')=s.available AND e.created_at>s.now-86400000);
END;
