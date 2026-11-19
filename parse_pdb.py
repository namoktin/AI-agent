
import os
from Bio.PDB import PDBParser
import numpy as np

pdb_path = r"C:\Users\Nam\Desktop\AI agent\benchmarks\gaia\data\attachments\7dd30055-0198-452e-8c25-f73dbe27dcb8.pdb"
parser = PDBParser(QUIET=True)
structure = parser.get_structure("5wb7", pdb_path)

atoms = list(structure.get_atoms())
if len(atoms) >= 2:
    atom1 = atoms[0]
    atom2 = atoms[1]
    coord1 = atom1.get_coord()
    coord2 = atom2.get_coord()
    dist_angstrom = float(np.linalg.norm(coord1 - coord2))
    print(f"DIST_ANGSTROM:{dist_angstrom}")
    print(f"ROUNDED_0_02:{round(dist_angstrom, 2)}")
    print(f"ROUNDED_NEAREST_PM:{round(dist_angstrom * 100) / 100.0}")
