-- Dung tích / khẩu phần của món (vd '700ml'), hiện trên POS và đồng bộ sang App.
ALTER TABLE products ADD COLUMN IF NOT EXISTS size_label VARCHAR(30);
