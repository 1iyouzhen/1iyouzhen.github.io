---
title: "Debugging an LLM Inference Accuracy Drop: MiniCPM-V 4.5 on SGLang"
date: 2026-12-09T08:51:00+08:00
slug: minicpm-v-4-5-sglang-accuracy-audit
description: "Tracing a MiniCPM-V 4.5 accuracy regression to misplaced Resampler positional embeddings and a broken thinking-mode prompt in SGLang."
summary: "Layer-by-layer comparisons and ablation experiments identify two independent SGLang bugs. Fixing both restores MiniCPM-V 4.5 benchmark accuracy and cuts mean MMMU latency from 7,381 ms to 1,553 ms."
tags: [MiniCPM-V, SGLang, LLM, Multimodal Inference, OCR, Debugging]
categories: [Engineering]
draft: false
math: false
---

While comparing inference implementations of **MiniCPM-V-4.5**, I found that SGLang performed noticeably worse than the original Hugging Face (HF) implementation on vision and OCR benchmarks. Through layer-by-layer numerical comparisons, full benchmark runs (**900 MMMU questions, 160 olmOCR pages with 845 unit tests, and 30 ShareGPT4V images**), and controlled ablation experiments, I identified and fixed **two independent bugs** in the implementation. Together, the fixes brought benchmark performance back into line with the HF reference.

---

## 1. Where the problem started and how I tested it

While evaluating inference backends for **MiniCPM-V-4.5**, I first noticed the discrepancy on the `Lin-Chen/ShareGPT4V` test set: **with the same MiniCPM-V-4.5 weights, SGLang was less accurate than the original HF implementation**. The investigation uncovered two problems:

- **Distorted visual features:** In `Resampler4_5.forward` in `sglang/srt/models/minicpmv.py`, SGLang used `k = x; v = x + pos_embed_2d`. The original HF `resampler.py` used `k = x + pos_embed_2d; v = x`. The 2D positional embeddings were being added to the wrong tensor.
- **Broken thinking-mode control:** MiniCPM-V 4.5 follows Qwen3's hybrid-thinking protocol. When `enable_thinking=False`, the prompt needs the suffix `<think>\n\n</think>\n\n`. SGLang omitted it, causing `<think>` tags to leak into the output.

To verify and fix both problems, I designed **four levels of diagnostic tests and ablation experiments** on **2× NVIDIA A100-SXM4-40GB GPUs**, using **BF16 and `temperature=0.0`**.

The MiniCPM-V 4.5 experiments compared these configurations:

- The original HF implementation, configured to answer directly.
- The original SGLang implementation, at upstream baseline commit `28cb54b`.
- SGLang with only the Resampler fix, correcting where positional embeddings are added to the visual features.
- SGLang with both the Resampler fix and the fix for tag leakage when thinking mode is disabled.

The evaluation had four layers:

- **Suite A — Layer-by-layer alignment:** Five probes covering OCR, scenes, tables, and subject-specific reasoning. I compared `input_ids`, ViT outputs, Resampler outputs, and the server's top-five first-token log probabilities in sequence.
- **Suite B — Full MMMU validation set, 900 questions:** Multidisciplinary visual reasoning with `max_tokens=512`. I recorded both **Raw** scores and **Stripped** scores after removing `<think>` blocks.
- **Suite C — Four olmOCR-bench subsets, 160 pages / 845 unit tests:** Dense small text, multi-column layouts, old scans, and complex tables, focusing on fine-grained spatial localization and OCR.
- **Suite D — 30 ShareGPT4V images:** A regression test on the visual and OCR key-point set where I first observed the problem.

---

## 2. The Resampler was adding 2D positional embeddings to Value

### 2.1 Why this was more than a small numerical error

In the Resampler, queries use `Q·K^T` to locate image patches at different spatial positions. The resulting attention weights aggregate `V` into the visual tokens passed to the LLM:

- With `k = x + pos_embed_2d; v = x`, the 2D sinusoidal positional embeddings participate only in spatial addressing through the attention weights. They do not alter the visual content carried by the values.
- With `k = x; v = x + pos_embed_2d`, the `Q·K^T` calculation loses the explicit 2D positional information. Meanwhile, the high-amplitude sine/cosine position vectors are mixed directly into the weighted values, introducing structured noise into the LLM projection layer.

Suite A's **2×2 cross-comparison of cosine similarities** provided numerical evidence for this diagnosis:

![Figure 1: Layer-by-layer comparison of MiniCPM-V 4.5 visual features](images/en/fig1_suiteA_resampler_cosine.png)

| Probe | ViT cosine similarity (SGL vs. HF) | **SGL before fix vs. original HF** (MaxDiff) | **SGL before fix vs. HF with K/V positional embeddings swapped** | **SGL after fix vs. original HF** (MaxDiff) |
|---|---:|---:|---:|---:|
| `sg4v_sample_00` (OCR) | 0.9957 | **0.9212** | **0.9994** | **0.9995** |
| `sg4v_sample_07` (OCR) | 0.9965 | **0.9212** | **0.9988** | **0.9991** |
| `sg4v_sample_10` (Scene) | 0.9981 | **0.9245** | **0.9993** | **0.9992** |
| `mmmu_Accounting_1` | 0.9935 | **0.8916** | **0.9996** | **0.9995** |
| `ocr_table_tests_0` | 0.9954 | **0.8999** | **0.9993** | **0.9993** |

The probes showed that:

1. The two implementations' ViT backbone outputs were almost identical.
2. Before the fix, Resampler feature cosine similarity dropped to **0.8916–0.9245**, while the maximum elementwise absolute difference reached **16.75**.
3. Deliberately introducing the same K/V positional-embedding swap into HF immediately brought its cosine similarity with the buggy SGLang implementation to **0.9988–0.9996**. Correcting SGLang restored similarity with the original HF implementation to **0.9991–0.9995**.

This also explained the improvement in the end-to-end benchmark results:

| Configuration | MMMU validation, 900 questions: Raw / Stripped | MMMU `<think>` leakage | MMMU mean completion tokens | olmOCR, four subsets: Raw / Stripped | olmOCR `<think>` leakage | ShareGPT4V, 30 images: Overall / OCR | SG4V `<think>` leakage |
|---|---:|---:|---:|---:|---:|---:|---:|
| **HF Transformers** (reference baseline) | **55.0%** / **54.9%** | 6/900 (0.67%) | 15.0 | — | — | **97.64%** / **92.92%** | 0/30 (0.0%) |
| **SGLang before fixes** (upstream) | 47.2% / 43.9% | 814/900 (90.44%) | 418.9 | 52.9% / 50.3% (447/845) | 113/160 (70.62%) | 97.08% / 93.75% | 9/30 (30.0%) |
| **SGLang, Resampler fix only** | 49.6% / 48.4% | 827/900 (91.89%) | 417.2 | 59.6% / 57.3% (495/830) | 96/158 (60.76%) | 98.33% / 95.00% | 8/30 (26.7%) |

---

## 3. `<think>` leakage and the input mismatch

After fixing only the Resampler, SGLang's inference accuracy still lagged behind the HF baseline. Looking at Suite A's `input_ids` immediately exposed a second, independent failure path.

### 3.1 A prompt that was seven tokens longer

| Probe | HF `input_ids` length | SGLang length before fixes | Difference | SGLang length after fixes | Exact token-by-token match |
|---|---:|---:|---:|---:|:---:|
| `sg4v_sample_00` | 357 | 364 | **+7** | **357** | **True** |
| `sg4v_sample_07` | 357 | 364 | **+7** | **357** | **True** |
| `sg4v_sample_10` | 688 | 695 | **+7** | **688** | **True** |
| `mmmu_Accounting_1` | 185 | 192 | **+7** | **185** | **True** |
| `ocr_table_tests_0` | 688 | 695 | **+7** | **688** | **True** |

Inspecting the prompt text and `sglang/srt/parser/conversation.py` explained the net difference of **seven tokens**.

**First, there were extra tokens at the beginning.** Upstream SGLang matched MiniCPM-V 4.5 to the older `minicpmv` template for MiniCPM-V 2.6:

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

Because this template defined a default `system_message`, it added a system prompt to the beginning of the input: `<|im_start|>system\nYou are a helpful assistant.<|im_end|>`.

**Second, tokens were missing at the end.** The official MiniCPM-V 4.5 chat template in `tokenizer_config.json` specifies:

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

With `enable_thinking=False`, HF prefills an empty thinking block, `<think>\n\n</think>\n\n`, at the end of the generation prompt to tell the model to answer directly. Upstream SGLang's **Conversation-template path ignored `chat_template_kwargs`**, so it did not add the required empty block. This compatibility issue allowed `<think>` tags to leak into the generated response.

---

### 3.2 The cost to answer usability and inference efficiency

When thinking mode was not disabled correctly, the model spent much of its output budget on reasoning. This increased inference latency and could exhaust `max_tokens`, truncating the response before the final answer appeared.

Consider `MMMU / validation_Accounting_1`, whose correct answer is `B`:

- **Before the SGLang fixes:** `prompt_tokens=192`, and the very first token was `<think>` with a log probability of `-0.0004`. The model continued generating reasoning, used the entire **512-token** output budget without giving an answer choice, and was truncated with `finish_reason="length"`.
- **After both SGLang fixes:** `prompt_tokens=185`, and the first token was the correct choice, `B`. Its log probability was close to vLLM's (`-0.670` for vLLM, `-0.657` for fixed SGLang). The entire response took just **two tokens**.

This example shows that the main cost was the change in output behavior, rather than the small increase in input length. A request that could have been answered directly instead entered a long reasoning sequence and failed to produce an answer within the budget.

The full benchmark showed the same pattern:

![Figure 2: The cascading costs of think-tag leakage](images/en/fig2_think_leak_truncation_latency.png)

- **Before the fixes:** Across the 900 MMMU questions, **90.4% (814/900)** of outputs contained `<think>` leakage, and **65.0% (585/900)** hit `max_tokens=512` and were truncated. Mean output length was **418.9 tokens**, and mean latency per question was **7,381 ms**.
- **After the fixes:** `<think>` leakage fell to **0.89% (8/900)**, and truncation fell to **2.4%** (compared with 1.6% for vLLM). Mean output length dropped to **20.6 tokens**, and mean latency per question dropped to **1,553 ms**, a **4.75× speedup** based on mean latency.

Even when **the raw output contains correct information, the final answer may still be unusable**. If the application strips thinking blocks, evaluating only Raw scores can overestimate the quality of the answer the user actually receives.

---

### 3.3 The fixes

I used a minimally invasive approach to preserve compatibility with older MiniCPM models:

- **Correct the visual positional embeddings:** Change `Resampler4_5` from `k=x, v=x+pos_embed_2d` to `k=x+pos_embed_2d, v=x`, matching the official HF implementation of MiniCPM-V 4.5.
- **Correct the chat template and thinking switch:** Add a dedicated MiniCPM-V 4.5 template, selected by model version, and remove the default system prompt inherited from the old template. Make the Conversation path read `chat_template_kwargs.enable_thinking`, append an empty thinking block when thinking is disabled, and append `<think>\n` when it is enabled.

---

## 4. Full benchmark results

### 4.1 Main ablation results, including differences from vLLM

![Figure 3: Full end-to-end benchmark ablation](images/en/fig3_end2end_ablation.png)

| Configuration | **MMMU, 900 questions:** Raw / Stripped (Δ vs. vLLM) | MMMU `<think>` leakage | MMMU truncation (`length`) | MMMU mean output / latency | **olmOCR, four subsets:** Raw / Stripped (Δ vs. vLLM) | olmOCR `<think>` leakage | **ShareGPT4V, 30 images:** Raw / Stripped macro score | SG4V `<think>` leakage |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Original HF** | **55.0% / 54.9%** | 0.67% | 0.0% | 15.0 tok / 724 ms | — | — | **97.64% / 97.64%** | 0/30 |
| **vLLM 0.34.0** (reference) | **54.1% / 54.4%** | 0.67% | 1.6% | 17.1 tok / 1,076 ms | **64.0% / 64.0%** | 0.0% | **97.64% / 97.64%** | 0/30 |
| **SGLang before fixes** | 47.2% / 43.9% | **90.4%** | **65.0%** | 418.9 tok / 7,381 ms | 52.9% / 50.3% | **70.6%** (113/160) | 97.08% / 95.42% | **9/30** |
| **SGLang, Resampler fix only** | 49.6% / 48.4% | 91.9% | 64.2% | 417.2 tok / 7,219 ms | 59.6% / 57.3% | 60.8% | 98.33% / 88.33% | 8/30 |
| **SGLang, both fixes** | **54.7% / 55.0%** | **0.89%** | **2.4%** | **20.6 tok / 1,553 ms** | **64.2% / 64.2%** (**+0.2 / +0.2**) | **0.0%** | **97.64% / 97.64%** | **0/30** |

### 4.2 olmOCR results by subset and test type

![Figure 4: Fine-grained olmOCR-bench results](images/en/fig4_olmocr_splits.png)

| Configuration | `long_tiny_text` (dense small text) | `multi_column` (multiple columns) | `old_scans` (old scans) | `table_tests` (tables) | **Common aggregate over three error-free subsets (120 pages / 595 tests)** | Truncation (`length`) | Mean output / latency |
|---|---:|---:|---:|---:|---:|---:|---:|
| **vLLM 0.34.0** | 60.4% | 84.3% | 27.3% | 89.4% | **65.5%** | 20.6% | 1160 tok / 20.6 s |
| **SGLang before fixes** | **35.2%** | 69.3% | 32.9% | 80.5% | 60.3% | **41.9%** | 1468 tok / 26.8 s |
| **SGLang, Resampler fix only** | **50.6%** | 69.9% | 36.6% | 84.1% | 63.2% | 39.9% | 1443 tok / 26.1 s |
| **SGLang, both fixes** | **61.1%** | **85.6%** | 26.4% | **88.9%** | **65.4%** | **21.7%** | 1153 tok / 21.5 s |

The breakdown by olmOCR assertion type showed the same pattern:

- `present` (text recall): 33.5% before fixes → **44.5%** with the Resampler fix alone → **47.9%** with both fixes (vLLM: 48.2%).
- `order` (reading order): 54.8% before fixes → 57.5% with the Resampler fix alone → **65.4% (+10.6 percentage points)** with both fixes, exactly matching vLLM's **65.4%**.
- `table` (table structure): 80.5% before fixes → 84.1% with the Resampler fix alone → **88.9%** with both fixes (vLLM: 89.4%).

---

### 4.3 Server-side first-token log probabilities: fixed SGLang vs. vLLM

| Probe | vLLM first token and top-1 log probability | SGLang first token before fixes | **SGLang first token and top-1 log probability after both fixes** | Top-five ranking agreement |
|---|---|---|---|---|
| `sg4v_sample_00` | `这张` (`-0.116`) | `这张` (`-0.269`; `<think>` ranked second) | **`这张` (`-0.127`)** | **All 5/5 match exactly** |
| `sg4v_sample_07` | `这张` (`-0.107`) | `这张` (`-0.499`; `<think>` ranked second) | **`这张` (`-0.119`)** | **All 5/5 match exactly** |
| `sg4v_sample_10` | `这张` (`-0.085`) | `<think>` (`-0.476`) | **`这张` (`-0.076`)** | **All 5/5 match exactly** |
| `mmmu_Accounting_1` | `B` (`-0.670`) | `<think>` (`-0.0004`) | **`B` (`-0.657`)** | **Top 4/4 match exactly** |
| `ocr_table_tests_0` | `The` (`-0.009`) | ```` ``` ```` (`-1.203`) | **`The` (`-0.019`)** | **Top 4/4 match HF** |

The Chinese token text above is preserved verbatim because these are the tokens actually returned by the models.

---

## 5. Lessons from the investigation

1. **When accuracy drops, first check whether the inference engine matches the official implementation.** If a deployed model performs substantially below expectations, use the official Hugging Face implementation as a reference and compare outputs with the same weights, inputs, and generation settings. Start with model structure, component implementations, and prompt construction. Then investigate low-level operators and numerical precision, instead of assuming an operator issue from the outset.

2. **Serving a multimodal model also requires correctly integrating its language model's templates and thinking interface.** For a model such as MiniCPM-V 4.5, which incorporates Qwen3, adapting the vision modules is only part of the work. The system prompt, `enable_thinking`, and generation prefix must follow the official `tokenizer_config.json` and chat template. Setting “disable thinking” in the request does not guarantee that the final prompt communicates that intent to the model. Inspect the actual constructed input to catch ineffective thinking controls and `<think>` leakage.

3. **Compare intermediate results with probes to locate the source of a discrepancy quickly.** A final answer can tell you that something is wrong, but component-level probes can help pinpoint why. Capture inputs, outputs, and intermediate tensors at key modules, compare them against the official implementation layer by layer, and identify where the first discrepancy appears. An agent can also help find implementation differences so that the investigation can focus on the relevant sections.

> For the code changes, see [sgl-project/sglang#55849](https://github.com/sgl-project/sglang/pull/55849). Many thanks to bbuf for helping me revise parts of the code.
