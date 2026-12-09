---
title: "一次 LLM 推理掉点的完整复盘"
date: 2026-12-09T08:51:00+08:00
slug: minicpm-v-4-5-sglang-accuracy-audit
description: "MiniCPM-V 4.5 在 SGLang 上的精度排查与修复实录：定位 Resampler 位置编码错误与思考模式模板兼容问题。"
summary: "通过逐层数值对齐和消融实验，定位并修复 SGLang 中两个独立问题，恢复 MiniCPM-V 4.5 的评测表现，并将 MMMU 平均延迟从 7,381 ms 降至 1,553 ms。"
tags: [MiniCPM-V, SGLang, LLM, 多模态推理, OCR, 精度排查]
categories: [工程实践]
draft: false
math: false
---

在对 **MiniCPM-V-4.5** 进行推理对比时，我发现 SGLang 在视觉/OCR 评测上的表现明显低于 HF 原版。经过逐层数值对齐、全量客观评测（MMMU 900 题 + olmOCR 160 页 / 845 单测 + ShareGPT4V 30 图）与严格消融实验，定位并修复了 **2 个独立的底层 Bug**，将所有评测指标全部拉回并与 HF 原版对齐。



---

## 1 问题起点与实验设计

在 **MiniCPM-V-4.5** 多模态推理选型中，我最早在 `Lin-Chen/ShareGPT4V` 测试集上观察到：**同一权重的 *MiniCPM-V-4.5* ，SGLang 的准确率低于 HF 原版**。2 个问题是：

- **特征偏移**：`sglang/srt/models/minicpmv.py` 的 `Resampler4_5.forward` 里写了 `k = x; v = x + pos_embed_2d`，而 HF 原版 `resampler.py` 是 `k = x + pos_embed_2d; v = x`，也就是 2D 位置编码的位置加反了。
- **think模式控制**：MiniCPM-V 4.5 采用 Qwen3 混合思考（hybrid thinking）协议，但 SGLang 这里忽略了 `enable_thinking=False` 中需要加 `<think>\n\n</think>\n\n` ，导致 `<think>` 标签泄露。


为了验证、修复这两个问题，我在 **2×NVIDIA A100-SXM4-40GB(BF16、temperature=0.0)** 上设计了**四级断层扫描 + 消融实验**：

对于 MiniCPM-v4.5 推理实验中验设置了这些配置：
- HF 原版直接输出答案；
- SGLang 原来的版本（上游基线 `28cb54b`）；
- SGLang 仅修 Resampler，即调整视觉向量位置编码加入位置；
- 以及 SGLang 修改 minicpmv-4.5 关闭 think 模式过程中标签泄露，以及 Resampler。

评测分四层：
- **Suite A 逐层对齐**：5 个覆盖 OCR、场景、表格、学科推理的探针，逐级比对 input_ids → ViT 输出 → Resampler 输出 → 服务端首 Token Top-5 Logprobs。
- **Suite B（MMMU Validation 全量 900 题）**：多学科视觉推理max_tokens=512，同时统计 Raw 与去 `<think>` 后的 Stripped 得分。
- **Suite C（olmOCR-bench 4 子集，160 页 / 845 单测）**：覆盖长篇密集小字、多栏排版、老旧扫描件、复杂表格，专测细粒度空间定位与 OCR 能力。
- **Suite D（ShareGPT4V 30 图）**：回测最早发现异常的视觉与 OCR 关键点集。

---

## 2 Resampler 把 2D 位置编码灌进了 Value

### 2.1 为什么这不只是微小误差？

在 Resampler 中，Query 通过 `Q·K^T` 查找图像不同空间位置的补丁，再用注意力权重对 `V` 加权聚合得到送给 LLM 的视觉 token：
- `k = x + pos_embed_2d; v = x`：2D 正弦位置编码只参与“空间寻址”算注意力权重，不污染视觉语义本身携带的信息。
- `k = x; v = x + pos_embed_2d`：一方面在后面的 Attention 计算过程中 `Q·K^T` 丧失了 2D 空间位置感知；另一方面，高幅值的 sin/cos 位置向量被直接加权混进了 `V`，变成结构化噪声直接送入 LLM 投影层。

Suite A 的 **2×2 余弦值交叉比对** 从数学上证明了以上判断的合理性：

![图 1：MiniCPM-V 4.5 视觉特征逐层断层扫描](images/fig1_suiteA_resampler_cosine.png)

| 探针样本 | ViT 余弦 (SGL vs HF) | **改前 SGL vs HF 原版** (MaxDiff) | **改前 SGL vs HF 互换KV位置编码** | **改后 SGL vs HF 原版** (MaxDiff) |
|---|---:|---:|---:|---:|
| `sg4v_sample_00` (OCR) | 0.9957 | **0.9212**  | **0.9994** | **0.9995**  |
| `sg4v_sample_07` (OCR) | 0.9965 | **0.9212**  | **0.9988** | **0.9991**  |
| `sg4v_sample_10` (Scene) | 0.9981 | **0.9245**| **0.9993** | **0.9992** |
| `mmmu_Accounting_1` | 0.9935 | **0.8916**| **0.9996** | **0.9995**|
| `ocr_table_tests_0` | 0.9954 | **0.8999**| **0.9993** | **0.9993**|

通过这个探针实验我们可以得到的结论是：
1. 两个版本的 ViT 主干几乎完全一致；
2. 改前 Resampler 特征余弦塌缩到 **0.8916~0.9245**，元素级最大绝对误差飙到 **16.75**；
3. 当把 HF 原版也改为写反两者的过程中，两者余弦值相似度立刻贴合到 **0.9988~0.9996**；修回 SGLang 后，与 HF 原版恢复到 **0.9991~0.9995**。

这也直接解释了端到端评测的现象中测试数据回升的现象：


| 配置 | MMMU Val（900 题）原始 / 剥离后 | MMMU `<think>` 泄露 | MMMU 平均补全 token 数 | olmOCR（4 个数据集划分）原始 / 剥离后 | olmOCR `<think>` 泄露 | ShareGPT4V（30 张图）综合 / OCR | SG4V `<think>` 泄露 |
|---|---:|---:|---:|---:|---:|---:|---:|
| **HF Transformers**（参考基线） | **55.0%** / **54.9%** | 6/900（0.67%） | 15.0 | — | — | **97.64%** / **92.92%** | 0/30（0.0%） |
| **SGLang 修复前**（上游版本） | 47.2% / 43.9% | 814/900（90.44%） | 418.9 | 52.9% / 50.3%（447/845） | 113/160（70.62%） | 97.08% / 93.75% | 9/30（30.0%） |
| **SGLang 仅 Resampler 修复** | 49.6% / 48.4% | 827/900（91.89%） | 417.2 | 59.6% / 57.3%（495/830） | 96/158（60.76%） | 98.33% / 95.00% | 8/30（26.7%） |

---

## 3 `<think>` 泄露与输入问题

只修完 Resampler 后，SGLang 依然比 HF 原版基线推理正确性低一点。查看 Suite A 的 `input_ids` 立刻发现了第二条完全独立的故障链：

### 3.1 +7 tokens 的 Prompt

| 探针 | HF `input_ids` 长度 | SGLang 改前长度 | 差值 | SGLang 修复后长度 | 逐 token 完全一致 |
|---|---:|---:|---:|---:|:---:|
| `sg4v_sample_00` | 357 | 364 | **+7** | **357** | **True** |
| `sg4v_sample_07` | 357 | 364 | **+7** | **357** | **True** |
| `sg4v_sample_10` | 688 | 695 | **+7** | **688** | **True** |
| `mmmu_Accounting_1` | 185 | 192 | **+7** | **185** | **True** |
| `ocr_table_tests_0` | 688 | 695 | **+7** | **688** | **True** |

拆开 prompt 文本和 `sglang/srt/parser/conversation.py` 后，这 `+7 tokens` 的来龙去脉变得很清楚了：

1. **头部多了 tokens**：SGLang 上游原始版本为 MiniCPM-V 4.5 匹配了 MiniCPM-V 2.6 的旧模板 `minicpmv`：

   ```python
   # Reference: https://huggingface.co/openbmb/MiniCPM-V-2_6#usage
   register_conv_template(
       Conversation(
           name="minicpmv",
           system_message="You are a helpful assistant",
           system_template="<|im_start|>system\n{system_message}.",
           roles=("<|im_start|>user", "<|im_start|>assistant"),
           sep="<|im_end|>\n",
           sep_style=SeparatorStyle.ADD_NEW_LINE_SINGLE,
           stop_str=("<|im_end|>", "<|endoftext|>"),
           image_token="(<image>./</image>)",
           video_token="(<video>./</video>)",
       )
   )
   ```

由于该模板设置了默认的 `system_message`，构造出的输入提示词头部多出了一段 system prompt：`<|im_start|>system\nYou are a helpful assistant.<|im_end|>`。

2. **尾部少了 tokens**：MiniCPM-V 4.5 官方 `tokenizer_config.json` 中的聊天模板规定：

   ```jinja2
   {%- if add_generation_prompt %}
       {{- '<|im_start|>assistant\n' }}
       {%- if enable_thinking is defined and enable_thinking is false %}
           {{- '<think>\n\n</think>\n\n' }}
       {%- endif %}
       {%- if enable_thinking is defined and enable_thinking is true %}
           {{- '<think>\n' }}
       {%- endif %}
   {%- endif %}
   ```

当设置 `enable_thinking=False` 时，HF 版本会在生成提示词的末尾预填充空思考块 `<think>\n\n</think>\n\n`，告知模型直接作答。而 SGLang 上游版本的 **Conversation 模板路径忽略了 `chat_template_kwargs`**，未根据该参数补充空思考块，这一兼容性问题最终导致 LM Head 在输出正文后泄露 `<think>` 标签。

---

### 3.2 降低答案可用性与推理效率

思考模式未被正确关闭后，模型会将大量输出预算用于生成思考内容。这既增加了推理延迟，也可能耗尽 `max_tokens`，导致最终答案尚未生成就被截断。

以 `MMMU / validation_Accounting_1`（标准答案为 `B`）为例：

- **SGLang 修复前**：`prompt_tokens=192`，首 token 就是 `<think>`（logprob 为 `-0.0004`）。模型随后持续生成思考内容，耗尽 **`512 tokens`** 的输出预算后，仍未给出选项，最终因达到长度上限而被截断（`finish_reason="length"`）。
- **SGLang 全部修复后**：`prompt_tokens=185`，首 token 为正确选项 `B`，其 logprob 与 vLLM 接近（vLLM 为 `-0.670`，SGLang 修复后为 `-0.657`），整个输出仅用 **`2 tokens`**。

该样本说明，问题的主要代价并非输入端多出的少量 token，而是输出行为发生了变化：本可直接作答的请求进入了长篇思考，最终未能在预算内输出答案。

全量统计也呈现出一致趋势：

![图 2：\<think\> 标签泄露的连锁代价](images/fig2_think_leak_truncation_latency.png)

- **修复前**：在 MMMU 的 900 道题中，**90.4%（814/900）** 的输出出现了 `<think>` 泄露，**65.0%（585/900）** 的输出达到 `max_tokens=512` 而被截断。平均输出长度为 **418.9 tokens**，平均单题延迟为 **7,381 ms**。
- **修复后**：`<think>` 泄露率降至 **0.89%（8/900）**，截断率降至 **2.4%**（vLLM 为 1.6%）；平均输出长度降至 **20.6 tokens**，平均单题延迟降至 **1,553 ms**，按平均延迟计算约为 **4.75× 加速**。

但是即使**原始输出中包含正确信息，也不意味着最终答案可用**。如果业务端剥离思考块，仅依据 Raw 得分评估效果，就可能高估用户实际收到的答案质量。

---

### 3.3 修复设计要点

在不破坏旧版本 MiniCPM 系列模型兼容性的前提下，采用最小侵入方案：

- **修正视觉位置编码**：将 `Resampler4_5` 中错误的 `k=x, v=x+pos_embed_2d` 改为 `k=x+pos_embed_2d, v=x`，与 MiniCPM-V4.5 实现的 HF 官方实现对齐。

- **修正聊天模板与思考开关**：新增 MiniCPM-V4.5 专用模板并按版本匹配，去掉旧模板附带的默认 system prompt；让 Conversation 路径读取 `chat_template_kwargs.enable_thinking`，关闭时补充空思考块，开启时补充 `<think>\n`。

---

## 4 全量实测数据

### 4.1 核心消融总表（含相对 vLLM 的 Δ）

![图 3：端到端客观评测全量消融对比](images/fig3_end2end_ablation.png)

| 配置 | **MMMU 900 题** Raw / Stripped (Δ vs vLLM) | MMMU `<think>` 泄露 | MMMU 截断率 (`length`) | MMMU 平均输出 / 延迟 | **olmOCR 4 子集** Raw / Stripped (Δ vs vLLM) | olmOCR `<think>` 泄露 | **ShareGPT4V 30 图** Raw / Stripped Macro | SG4V `<think>` 泄露 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **HF 原版**| **55.0% / 54.9%**| 0.67%| 0.0% | 15.0 tok / 724 ms | — | — | **97.64% / 97.64%** | 0/30 |
| **vLLM 0.34.0** (参照) | **54.1% / 54.4%** | 0.67%  | 1.6% | 17.1 tok / 1,076 ms | **64.0% / 64.0%** | 0.0% | **97.64% / 97.64%** | 0/30 |
| **SGLang 改前** | 47.2% / 43.9%| **90.4%** | **65.0%** | 418.9 tok / 7,381 ms | 52.9% / 50.3% | **70.6%** (113/160) | 97.08% / 95.42% | **9/30** |
| **SGLang 仅修 Resampler** | 49.6% / 48.4%| 91.9% | 64.2% | 417.2 tok / 7,219 ms | 59.6% / 57.3% | 60.8%| 98.33% / 88.33% | 8/30 |
| **SGLang 两者全修** | **54.7% / 55.0%** | **0.89%**| **2.4%** | **20.6 tok / 1,553 ms** | **64.2% / 64.2%** (**+0.2 / +0.2**) | **0.0%**| **97.64% / 97.64%** | **0/30** |

### 4.2 olmOCR 四子集与测试类型细粒度拆解

![图 4：olmOCR-bench 细粒度能力拆解](images/fig4_olmocr_splits.png)

| 配置 | `long_tiny_text` (密集小字) | `multi_column` (多栏) | `old_scans` (老扫描) | `table_tests` (表格) | **无错 3 子集公共汇总 (120p / 595 测)** | 截断率 (`length`) | 平均输出 / 延迟 |
|---|---:|---:|---:|---:|---:|---:|---:|
| **vLLM 0.34.0** | 60.4%| 84.3% | 27.3%| 89.4% | **65.5%**| 20.6% | 1160 tok / 20.6s |
| **SGLang 改前** | **35.2%**| 69.3%| 32.9%| 80.5%| 60.3%| **41.9%** | 1468 tok / 26.8s |
| **SGLang 仅修 Resampler** | **50.6%**| 69.9%| 36.6% | 84.1%| 63.2% | 39.9% | 1443 tok / 26.1s |
| **SGLang 两者全修** | **61.1%**| **85.6%**| 26.4%| **88.9%**| **65.4%**| **21.7%** | 1153 tok / 21.5s |

按 olmOCR 断言类型看同样清晰：
- `present`（文本召回）：改前 33.5% → 仅修 Resampler **44.5%** → 全修 **47.9%**（vLLM 48.2%）；
- `order`（阅读顺序）：改前 54.8% → 仅修 Resampler 57.5% → 全修 **65.4% (+10.6 pp)**（vLLM `65.4%`，完全一致）；
- `table`（表格结构）：改前 80.5% → 仅修 Resampler 84.1% → 全修 **88.9%**（vLLM 89.4%）。

---

### 4.3 服务端首 Token Logprobs 对齐（全修后 vs vLLM）

| 探针 | vLLM 首 Token & Top-1 Logprob | SGLang 改前首 Token | **SGLang 全修后首 Token & Top-1 Logprob** | Top-5 排序对齐度 |
|---|---|---|---|---|
| `sg4v_sample_00` | `这张` (`-0.116`) | `这张` (`-0.269`, 第2名 `<think>`) | **`这张` (`-0.127`)** | **5/5 完全一致** |
| `sg4v_sample_07` | `这张` (`-0.107`) | `这张` (`-0.499`, 第2名 `<think>`) | **`这张` (`-0.119`)** | **5/5 完全一致** |
| `sg4v_sample_10` | `这张` (`-0.085`) | `<think>` (`-0.476`) | **`这张` (`-0.076`)** | **5/5 完全一致** |
| `mmmu_Accounting_1` | `B` (`-0.670`) | `<think>` (`-0.0004`) | **`B` (`-0.657`)** | **前 4/4 完全一致** |
| `ocr_table_tests_0` | `The` (`-0.009`) | ```` ``` ```` (`-1.203`) | **`The` (`-0.019`)** | **前 4/4 与 HF 一致** |


---

## 5 排查过程中的思考

1. **准确率异常时，先检查推理引擎与官方实现是否一致。** 当模型部署后的准确率明显低于预期，应以 HuggingFace 官方实现为基准，在相同权重、输入和生成配置下对比输出。优先检查模型结构、组件实现和提示词构造是否对齐，再深入排查底层算子与数值精度问题，避免一开始就把偏差归因于算子等问题。

2. **服务多模态模型时，要正确适配语言模型的模板与思考接口。** 对 MiniCPM-V 4.5 这类集成 Qwen3 的多模态模型，不能只完成视觉模块的适配，还要依据官方 `tokenizer_config.json` 和聊天模板，正确处理 system prompt、`enable_thinking` 及对应的生成前缀。请求中设置了“关闭思考”，并不代表模型实际收到的提示词已经表达了这一意图；必须检查最终构造的输入，才能避免思考开关失效和 `<think>` 标签泄露。

3. **通过探针对比中间结果，快速定位偏差来源。** 最终答案只能说明模型表现异常，组件级探针或许是一个帮助快速定位原因的方法。可以在关键模块中捕获输入、输出及中间张量，与官方实现逐层对比，找到偏差首次出现的位置。还有一种办法就是 Agent 辅助对比找差异，然后重点分析差异部分。


>代码修改的思路：[sgl-project/sglang#55849](https://github.com/sgl-project/sglang/pull/55849)。最后，非常感谢bbuf老师帮助我修改了部分代码。
