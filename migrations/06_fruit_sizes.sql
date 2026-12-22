-- =============================================================================
--  REPO 1 (POS) · MIGRATION 06 — danh mục "Trái cây gọt sẵn" + 3 size S/M/L
--  (trước đây tên là "Trái cây chấm muối" — tự đổi tên nếu còn). An toàn chạy lại.
-- =============================================================================
UPDATE categories SET name = 'Trái cây gọt sẵn', app_category = 'Trái cây gọt sẵn'
 WHERE name = 'Trái cây chấm muối'
   AND NOT EXISTS (SELECT 1 FROM categories WHERE name = 'Trái cây gọt sẵn');

INSERT INTO categories (name, display_order, app_category)
SELECT 'Trái cây gọt sẵn', 4, 'Trái cây gọt sẵn'
 WHERE NOT EXISTS (SELECT 1 FROM categories
                    WHERE name IN ('Trái cây gọt sẵn', 'Trái cây chấm muối')
                       OR app_category IN ('Trái cây gọt sẵn', 'Trái cây chấm muối'));

INSERT INTO options (name, price, group_name)
SELECT v.name, 0, 'Kích cỡ'
  FROM (VALUES ('S · 400g'), ('M · 600g'), ('L · 800g')) AS v(name)
 WHERE NOT EXISTS (SELECT 1 FROM options o
                    WHERE o.name = v.name AND o.group_name = 'Kích cỡ');
