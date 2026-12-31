# Licensed under the Apache License, Version 2.0.

import unittest
from types import SimpleNamespace

from generate import completion, generate


def tokens(*parts):
    for i, part in enumerate(parts):
        yield SimpleNamespace(text=part, generation_tokens=i + 1, finish_reason=None)


class FramingTest(unittest.TestCase):
    def test_outer_object_only(self):
        text = '{"calls":[{"by":["}","{"]}]}'
        stream = tokens("  ", text[:-2], text[-2:] + '"', "ignored")
        self.assertEqual(completion(stream, 10**16, True), (text, 3, "stop"))
        self.assertEqual(next(stream).text, "ignored")

    def test_end_of_sequence_retains_invalid_suffix(self):
        self.assertEqual(completion(tokens('{}','"'), 10**16, False), ('{}"', 2, 'length'))

    def test_no_prefix_or_partial_repair(self):
        for malformed in ('example {}', '{"nested":{}', '[{}]', '{!}{}', '{"calls":"unterminated}'):
            self.assertEqual(completion(tokens(malformed), 10**16, True), (malformed, 1, 'length'))

    def test_deadline_wins_even_at_a_frame_boundary(self):
        self.assertEqual(completion(tokens('{}'), 0, True), ('{}', 1, 'timeout'))
        self.assertEqual(completion(tokens(), 10**16, True), ('', 0, 'length'))

    def test_an_unsubmitted_prompt_charges_no_tokens(self):
        request = {"max_tokens": 2, "max_output": 3072}
        for prompt in ([1, 2], [1, 2, 3]):
            self.assertEqual(generate(request, prompt, self.fail),
                             {"input_tokens": 0, "output_tokens": 0, "text": "", "finish_reason": "length"})

    def test_stream_creation_preserves_the_original_error(self):
        def unavailable(_):
            raise RuntimeError("model unavailable")

        with self.assertRaisesRegex(RuntimeError, "model unavailable"):
            generate({"max_tokens": 10, "max_output": 3}, [0], unavailable)


if __name__ == "__main__":
    unittest.main()
