-- share no longer keeps writes waiting for the operator: a write over /mcp is
-- taken only from the Tracon node, which asks first. Nothing reads this table.
DROP TABLE pending;
