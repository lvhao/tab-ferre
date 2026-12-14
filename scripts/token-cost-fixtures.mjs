#!/usr/bin/env node
// Fixtures for the per-action token-cost measurements (reports/tab-ferre/token-cost-2026-12-14.md).
// Starts a local static server with three pages; no external network, no page scripts other
// than one tiny change handler so `snapshot --since` has a real delta to describe.
//
//   node scripts/token-cost-fixtures.mjs [port]
//
// Port defaults to 18290.

import { createServer } from 'node:http';

const port = Number(process.argv[2] || 18290);

const form = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>入职信息登记</title>
<style>body{font:14px/1.5 system-ui;margin:24px}label{display:block;margin:8px 0 2px}input,select,textarea{width:320px;padding:6px}fieldset{margin:12px 0}</style>
</head><body>
<h1>入职信息登记</h1>
<p>请填写以下信息，带 * 为必填项。提交后由 HR 在 3 个工作日内审核。</p>
<form id="onboarding">
  <label for="name">姓名 *</label><input id="name" name="name" type="text" placeholder="请输入真实姓名" required>
  <label for="email">邮箱 *</label><input id="email" name="email" type="email" placeholder="name@example.com" required>
  <label for="phone">手机号 *</label><input id="phone" name="phone" type="tel" placeholder="11 位手机号" required>
  <label for="idcard">身份证号</label><input id="idcard" name="idcard" type="text" placeholder="仅用于入职备案">
  <label for="birth">出生日期</label><input id="birth" name="birth" type="date">
  <label for="start">期望入职日期</label><input id="start" name="start" type="date">
  <label for="salary">期望月薪（元）</label><input id="salary" name="salary" type="number" min="0" step="1000">
  <label for="site">常用办公地点</label><input id="site" name="site" type="text" placeholder="城市 / 园区">
  <label for="address">现居住地址</label><input id="address" name="address" type="text" placeholder="街道门牌">
  <label for="emergency">紧急联系人</label><input id="emergency" name="emergency" type="text" placeholder="姓名与电话">
  <label for="bio">个人简介</label><textarea id="bio" name="bio" rows="4" placeholder="200 字以内"></textarea>
  <label for="dept">意向部门</label>
  <select id="dept" name="dept">
    <option value="">请选择</option><option>研发</option><option>产品</option><option>设计</option><option>运营</option><option>职能</option>
  </select>
  <label for="level">期望职级</label>
  <select id="level" name="level">
    <option value="">请选择</option><option>初级</option><option>中级</option><option>高级</option><option>专家</option>
  </select>
  <label for="source">招聘渠道</label>
  <select id="source" name="source">
    <option value="">请选择</option><option>官网</option><option>内推</option><option>招聘平台</option><option>校园招聘</option>
  </select>
  <fieldset><legend>工作类型</legend>
    <label><input type="radio" name="kind" value="full" checked> 全职</label>
    <label><input type="radio" name="kind" value="part"> 兼职</label>
    <label><input type="radio" name="kind" value="intern"> 实习</label>
  </fieldset>
  <fieldset><legend>可到岗时间</legend>
    <label><input type="checkbox" name="when" value="now" checked> 两周内</label>
    <label><input type="checkbox" name="when" value="month"> 一个月内</label>
    <label><input type="checkbox" name="when" value="flexible"> 可协商</label>
  </fieldset>
  <label><input type="checkbox" name="agree" required> 我已阅读并同意《个人信息处理告知》</label>
  <button type="button" id="save">保存草稿</button>
  <button type="submit">提交申请</button>
  <p id="status" role="status"></p>
</form>
<script>
  document.getElementById('save').addEventListener('click', () => {
    document.getElementById('status').textContent = '草稿已保存于 ' + new Date().toLocaleTimeString('zh-CN');
  });
</script>
</body></html>`;

const row = index => {
  const id = String(2026120000 + index);
  const names = ['王小明', '李静', '张伟', '陈晓', '刘洋', '赵敏', '周杰', '吴芳', '徐磊', '孙悦'];
  const cities = ['上海', '北京', '深圳', '杭州', '成都'];
  const status = index % 3 === 0 ? '待处理' : index % 3 === 1 ? '已发货' : '已完成';
  return `<tr>
    <td><input type="checkbox" aria-label="选择订单 ${id}"></td>
    <td><a href="/orders/${id}">${id}</a></td>
    <td>${names[index % names.length]}</td>
    <td>${cities[index % cities.length]}</td>
    <td>¥${(199 + index * 37).toFixed(2)}</td>
    <td>${status}</td>
    <td><button type="button" data-order="${id}">标记已处理</button></td>
  </tr>`;
};

const rows = Array.from({ length: 50 }, (_, index) => row(index)).join('\n');

const list = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>订单列表</title>
<style>body{font:14px/1.5 system-ui;margin:24px}table{border-collapse:collapse}th,td{border:1px solid #ccc;padding:6px 10px;text-align:left}th button{font:inherit}</style>
</head><body>
<h1>订单列表</h1>
<p>共 50 条订单，按创建时间倒序。点击表头可排序。</p>
<table id="orders">
  <thead><tr>
    <th scope="col"><input type="checkbox" aria-label="全选"></th>
    <th scope="col"><button type="button">订单号</button></th>
    <th scope="col"><button type="button">客户</button></th>
    <th scope="col"><button type="button">城市</button></th>
    <th scope="col"><button type="button">金额</button></th>
    <th scope="col"><button type="button">状态</button></th>
    <th scope="col">操作</th>
  </tr></thead>
  <tbody>
${rows}
  </tbody>
</table>
<p id="status" role="status"></p>
<script>
  document.querySelector('#orders tbody').addEventListener('click', event => {
    const button = event.target.closest('button[data-order]');
    if (!button) return;
    button.disabled = true;
    button.textContent = '已处理';
    document.getElementById('status').textContent = '订单 ' + button.dataset.order + ' 已标记';
  });
</script>
</body></html>`;

const nav = Array.from({ length: 12 }, (_, index) =>
  `<a href="#sec-${index}">经营模块 ${index + 1}</a>`).join('');
const cells = Array.from({ length: 12 }, (_, rowIndex) => `<tr>
  <td>指标 ${rowIndex + 1}</td><td>${(1000 + rowIndex * 137).toLocaleString()}</td>
  <td>${(rowIndex * 3.7).toFixed(1)}%</td><td>${(rowIndex * 1.3).toFixed(2)}</td>
  <td><button type="button">查看明细</button></td></tr>`).join('');
const side = Array.from({ length: 24 }, (_, index) =>
  `<li><a href="#item-${index}">报表 ${index + 1}</a></li>`).join('');
const deep = Array.from({ length: 30 }, (_, index) =>
  `<div class="lvl-${index}"><span>层级 ${index}</span><div>`).join('') +
  '<button type="button">深层按钮</button>' + '</div>'.repeat(30);
const sections = Array.from({ length: 4 }, (_, index) => `
<section id="sec-${index}">
  <h2>经营模块 ${index + 1}</h2>
  <p>本模块汇总最近 30 天的核心指标，数据每小时刷新一次。异常值会以红色标注。</p>
  <table><thead><tr><th>指标</th><th>数值</th><th>环比</th><th>同比</th><th>操作</th></tr></thead>
  <tbody>${cells}</tbody></table>
  <ul>${Array.from({ length: 8 }, (_, item) => `<li>明细 ${index + 1}-${item + 1}：说明文本</li>`).join('')}</ul>
</section>`).join('');

const complex = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>经营分析看板</title>
<style>body{font:14px/1.5 system-ui;margin:0}header,aside,main{padding:12px}table{border-collapse:collapse}td,th{border:1px solid #ddd;padding:4px 8px}main section{margin:12px 0}</style>
</head><body>
<header><h1>经营分析看板</h1><nav>${nav}</nav></header>
<p><button type="button" id="refresh">刷新数据</button> <span id="status" role="status">上次刷新：刚刚</span></p>
<div style="display:flex">
<aside><h2>报表目录</h2><ul>${side}</ul></aside>
<main>
${sections}
<section><h2>深层结构</h2>${deep}</section>
</main></div>
<footer><p>数据口径见帮助文档；本页为测量用固定数据。</p></footer>
<script>
  document.getElementById('refresh').addEventListener('click', () => {
    document.getElementById('status').textContent = '上次刷新：' + new Date().toLocaleTimeString('zh-CN');
  });
</script>
</body></html>`;

const pages = {
  '/form': ['text/html; charset=utf-8', form],
  '/list': ['text/html; charset=utf-8', list],
  '/complex': ['text/html; charset=utf-8', complex]
};

createServer((request, response) => {
  const path = new URL(request.url, `http://127.0.0.1:${port}`).pathname;
  const page = pages[path];
  if (!page) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('not found');
    return;
  }
  response.writeHead(200, { 'content-type': page[0], 'cache-control': 'no-store' });
  response.end(page[1]);
}).listen(port, '127.0.0.1', () => {
  console.log(`token-cost fixtures on http://127.0.0.1:${port}/form http://127.0.0.1:${port}/list http://127.0.0.1:${port}/complex`);
});
