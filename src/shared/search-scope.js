// src/shared/search-scope.js — search_text / list_dir 的「扫描范围」真源（纯函数，无 IO）
//
// 为什么要有（2026-12 实测事故）：search_text 的目录递归只跳 node_modules/.git/dist 等
// 构建目录，于是 e2e profile 缓存（test/userdata-*，2074 个 Cache/leveldb 文件）、探针归档
// （_scratch/ 909 + _scan/ 674）、调研抓页（so_*.html 每份 500KB）全进了扫描清单 ——
// 2000 文件预算在扫到真文件之前就被吃光，note 只说「仅扫描了前 2000 个」，
// **真文件可能根本没被扫到**（静默漏检，与「截断吞关键词」同族：给的是假答案）。
// 修法不是调大预算（缓存永远比真文件多），是把「不是源码/文档」的目录与文件挡在清单外。
//
// 边界（刻意保守）：
// · 只挡**目录名**与**根目录散件形态**，不挡任何正常源码/文档扩展名；
// · 用户直接指定被跳目录里的**单个文件**仍然可读可搜（walk 只管目录递归，单文件路径不经这里）；
// · 跳过必须计数、必须进 note（调用方负责）——「跳过」不许被读成「没有命中」。
// · list_dir 不套这份名单：列目录是「看有什么」，用户点名 _scratch 就该看见里面；
//   search_text 是「找内容」，预算有限才需要范围闸。两者口径不同是刻意的。

// 构建/依赖/缓存目录：任何层级同名都跳（原 SKIP_DIRS 并入，唯一真源）
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '.cache']);

// 本机状态/临时产物目录：e2e profile（Cache/GPUCache/leveldb）、探针归档、下划线临时目录。
// 按前缀/名字认，不按位置 —— 这类目录只会随场景增加（.gitignore 里 userdata-* 同款教训）。
function isStateDir(name) {
  return name.startsWith('userdata') || name.startsWith('_') || name === 'personal' || name === 'private';
}

// 根目录散件形态：调研抓页（搜索引擎/GitHub API 原始响应）、数据备份、删除审计账。
// 只在**工作目录根**这一层认（子目录里的同名文件可能是真夹具，别误伤）。
const ROOT_JUNK_RE = /^(gh_.*\.(json|md)|(baidu|bing|sogou|so|jobui|maimai)_.*\.(html|xml)|store\.backup-.*\.json|_deletion-log\.(js|jsonl)|_pre_hash\.json)$/;

// walk 用：这个目录要不要整棵跳过（构建目录 + 本机状态目录）
function skipDir(name) {
  return SKIP_DIRS.has(name) || isStateDir(name);
}

// walk 用：根目录这一层的散件要不要跳过（仅根层调用；子目录文件一律不套）
function skipRootFile(name) {
  return ROOT_JUNK_RE.test(name);
}

module.exports = { SKIP_DIRS, isStateDir, ROOT_JUNK_RE, skipDir, skipRootFile };