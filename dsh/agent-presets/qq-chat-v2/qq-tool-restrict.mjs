// re-export 殼：qq-tool-restrict 的權威實現只有一份，在
// plugins/qq-agent-presets/qq-tool-restrict.mjs（bundle 內，preset 行按包名引用）。
//
// DSH 0.1.7 起 ~/.dsh/.agent-presets/<preset>/ 不再被讀取，這個路徑本身也不再是
// 「裝進 DSH 的東西」；保留它只是為了讓倉庫裡按老路徑 import/讀文件的腳本
// （test-audit-setup-guards.mjs 等）繼續工作，並且明確指向唯一實現。
export * from '../../../plugins/qq-agent-presets/qq-tool-restrict.mjs'
