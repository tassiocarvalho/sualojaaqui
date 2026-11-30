import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

export class PaginationQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 20;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export class CatalogPageQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsUUID()
  afterId?: string;
}

export function catalogPage<Row extends { id: string }, Item>(rows: Row[], pageSize: number, map: (row: Row) => Item) {
  const page = rows.slice(0, pageSize);
  return { items: page.map(map), nextCursor: rows.length > pageSize ? page.at(-1)!.id : null };
}

export const toSkipTake = ({ page, pageSize }: PaginationQueryDto) => ({
  skip: (page - 1) * pageSize,
  take: pageSize,
});
