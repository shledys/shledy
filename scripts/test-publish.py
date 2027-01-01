"""No GitHub, SSH or signing credentials required."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import publish as p

class ReleaseTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.asset=Path(temp.name)/'alpha.json'
        self.asset.write_text('fixture')
        self.state=dict(assets=[],isDraft=True,isPrerelease=True,targetCommitish='abc')
        self.uploads=0
        fake=patch.object(p,'gh',self.gh)
        fake.start()
        self.addCleanup(fake.stop)

    def gh(self,action,*args):
        if action=='list': return '[{"tagName":"v1"}]'
        if action=='view': return json.dumps(self.state)
        if action=='upload':
            self.uploads+=1
            self.state['assets']=[dict(name=self.asset.name,state='uploaded',digest='sha256:'+p.digest(self.asset))]
            return ''
        self.fail(action)

    def send(self):
        return p.upload('v1','abc',[self.asset],'fixture')

    def test_resume(self):
        self.assertTrue(self.send())
        self.assertTrue(self.send())
        self.state['isDraft']=False
        self.assertFalse(self.send())
        self.assertEqual(self.uploads,1)

    def test_immutable(self):
        self.send()
        self.state['isDraft']=False
        self.asset.write_text('changed')
        with self.assertRaisesRegex(RuntimeError,'published assets'): self.send()
        self.assertEqual(self.uploads,1)

    def test_wrong_target(self):
        self.state['targetCommitish']='other'
        with self.assertRaisesRegex(RuntimeError,'target'): self.send()
        self.assertEqual(self.uploads,0)

    def test_unexpected_asset(self):
        self.send()
        self.state['assets'].append(dict(name='extra',state='uploaded',digest='x'))
        with self.assertRaisesRegex(RuntimeError,'verification'): self.send()

if __name__=='__main__':
    unittest.main()