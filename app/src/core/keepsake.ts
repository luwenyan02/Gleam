import type { BillRef, WishBill, WishCategory } from './repo/wishRepo';

/** 只投影可回顾的正式片段。心愿以单次体验为单位，标记完成时间不替代实际日期。 */
export interface Keepsake {
  key: string;
  source: 'diary' | 'wish';
  id: number | string;
  createdAt: number;
  updatedAt: number;
  visitId?: string;
  date: string; // 本地 YYYY-MM-DD，未知为 ''
  title: string;
  text: string; // 正文或单次体验感想
  tags: string[];
  photos: number[];
  mood?: string;
  category?: WishCategory;
  who?: string;
  note?: string; // 最初的心愿备注
  free?: boolean;
  bills: BillRef[];
}
export interface KeepsakeCollection {
  items: Keepsake[]; // 排除全局已隐藏，按实际日期倒序，未知在末尾
  hidden: Keepsake[]; // 只供已隐藏管理页
  removed: string[]; // 仅移出博物馆的片段 key
  bills: Map<number, WishBill>;
  hideAmounts: boolean;
}
